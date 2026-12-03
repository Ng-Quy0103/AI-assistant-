import OpusScript from 'opusscript';
import { MPEGDecoder } from 'mpg123-decoder';

export const INPUT_SAMPLE_RATE = 16000;
export const OUTPUT_SAMPLE_RATE = 24000;
export const FRAME_DURATION_MS = 60;
export const INPUT_FRAME_SAMPLES = (INPUT_SAMPLE_RATE * FRAME_DURATION_MS) / 1000;   // 960 mẫu
export const OUTPUT_FRAME_SAMPLES = (OUTPUT_SAMPLE_RATE * FRAME_DURATION_MS) / 1000; // 1440 mẫu

/**
 * Tạo bộ giải mã Opus 16kHz Mono cho từng phiên kết nối ESP32
 */
export function createOpusDecoder16k() {
  return new OpusScript(INPUT_SAMPLE_RATE, 1, OpusScript.Application.VOIP);
}

/**
 * Tạo bộ mã hóa Opus 24kHz Mono cho luồng TTS trả về ESP32
 */
export function createOpusEncoder24k() {
  const encoder = new OpusScript(OUTPUT_SAMPLE_RATE, 1, OpusScript.Application.AUDIO);
  try {
    // Đặt bitrate ~32kbps cho giọng nói rõ nét và nhẹ băng thông Wi-Fi ESP32
    if (typeof encoder.setBitrate === 'function') {
      encoder.setBitrate(32000);
    }
  } catch {
    // Bỏ qua nếu bản WASM không hỗ trợ setBitrate
  }
  return encoder;
}

/**
 * Tách gói nhị phân từ ESP32 theo BinaryProtocol v1 / v2 / v3 (khớp websocket_protocol.cc)
 */
export function unpackIncomingAudioPacket(rawBuffer, protocolVersion = 1) {
  const buf = Buffer.isBuffer(rawBuffer) ? rawBuffer : Buffer.from(rawBuffer);
  if (protocolVersion === 2) {
    // struct BinaryProtocol2: version(u16), type(u16), reserved(u32), timestamp(u32), payload_size(u32), payload[]
    if (buf.length < 16) return null;
    const type = buf.readUInt16BE(2);
    const timestamp = buf.readUInt32BE(8);
    const payloadSize = buf.readUInt32BE(12);
    if (type !== 0 || buf.length < 16 + payloadSize) return null;
    return { timestamp, opus: buf.subarray(16, 16 + payloadSize) };
  }
  if (protocolVersion === 3) {
    // struct BinaryProtocol3: type(u8), reserved(u8), payload_size(u16), payload[]
    if (buf.length < 4) return null;
    const type = buf.readUInt8(0);
    const payloadSize = buf.readUInt16BE(2);
    if (type !== 0 || buf.length < 4 + payloadSize) return null;
    return { timestamp: 0, opus: buf.subarray(4, 4 + payloadSize) };
  }
  return { timestamp: 0, opus: buf };
}

/**
 * Đóng gói khung Opus gửi xuống ESP32 theo BinaryProtocol v1 / v2 / v3
 */
export function packOutgoingAudioPacket(opusBuffer, protocolVersion = 1, timestamp = 0) {
  const payload = Buffer.isBuffer(opusBuffer) ? opusBuffer : Buffer.from(opusBuffer);
  if (protocolVersion === 2) {
    const header = Buffer.alloc(16);
    header.writeUInt16BE(2, 0);
    header.writeUInt16BE(0, 2); // 0 = OPUS
    header.writeUInt32BE(0, 4);
    header.writeUInt32BE(timestamp >>> 0, 8);
    header.writeUInt32BE(payload.length, 12);
    return Buffer.concat([header, payload]);
  }
  if (protocolVersion === 3) {
    const header = Buffer.alloc(4);
    header.writeUInt8(0, 0);
    header.writeUInt8(0, 1);
    header.writeUInt16BE(payload.length, 2);
    return Buffer.concat([header, payload]);
  }
  return payload;
}

/**
 * Tính năng lượng AC RMS (đã khử thành phần một chiều DC offset của micro INMP441)
 */
export function computePcmRms(pcmBuf) {
  const sampleCount = pcmBuf.length >> 1;
  if (sampleCount === 0) return 0;
  let sum = 0;
  for (let i = 0; i < sampleCount; i++) {
    sum += pcmBuf.readInt16LE(i * 2);
  }
  const mean = sum / sampleCount;
  let sumSq = 0;
  for (let i = 0; i < sampleCount; i++) {
    const ac = pcmBuf.readInt16LE(i * 2) - mean;
    sumSq += ac * ac;
  }
  return Math.sqrt(sumSq / sampleCount);
}

/**
 * Tạo tệp WAV 16kHz, 16-bit, Mono chuẩn RIFF từ Buffer PCM s16le
 */
export function buildWavBuffer(pcmBuffer, sampleRate = INPUT_SAMPLE_RATE, channels = 1) {
  const byteRate = sampleRate * channels * 2;
  const blockAlign = channels * 2;
  const dataSize = pcmBuffer.length;
  const header = Buffer.alloc(44);

  header.write('RIFF', 0);
  header.writeUInt32LE(36 + dataSize, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);        // Subchunk1Size (PCM)
  header.writeUInt16LE(1, 20);         // AudioFormat = 1 (PCM)
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(16, 34);        // BitsPerSample = 16
  header.write('data', 36);
  header.writeUInt32LE(dataSize, 40);

  return Buffer.concat([header, pcmBuffer]);
}

/**
 * Bộ phân đoạn giọng nói (VAD) thông minh cho chế độ auto / realtime / manual
 */
export class SpeechSegmenter {
  constructor(options = {}) {
    this.rmsThreshold = options.rmsThreshold || 55;
    this.silenceMs = options.silenceMs || 720;
    this.minSpeechMs = options.minSpeechMs || 180;
    this.maxSpeechMs = options.maxSpeechMs || 8000;
    this.preRollFrames = 7; // Giữ lại 420ms đầu câu để không mất âm đầu tiếng Việt
    this.recent = []; // RMS của ~1.5 giây gần nhất (giữ qua các lần reset) để ước lượng nền ồn
    this.reset('auto');
  }

  updateSettings({ rmsThreshold, silenceMs, minSpeechMs }) {
    if (rmsThreshold) this.rmsThreshold = Number(rmsThreshold);
    if (silenceMs) this.silenceMs = Number(silenceMs);
    if (minSpeechMs) this.minSpeechMs = Number(minSpeechMs);
  }

  reset(mode = 'auto') {
    this.mode = mode;
    this.preRoll = [];
    this.speechFrames = [];
    this.speaking = false;
    this.consecutiveVoiceMs = 0;
    this.consecutiveSilenceMs = 0;
    this.totalSpeechMs = 0;
    this.noiseFloor = 10;
    this.speechLevel = 0;
  }

  /**
   * Đưa 1 khung PCM 60ms (16kHz s16le) vào bộ phân đoạn.
   * Trả về Buffer PCM hoàn chỉnh nếu phát hiện người dùng đã nói xong câu, ngược lại trả về null.
   */
  pushPcmFrame(pcmFrame) {
    if (this.mode === 'manual') {
      this.speechFrames.push(pcmFrame);
      this.totalSpeechMs += FRAME_DURATION_MS;
      if (this.totalSpeechMs >= this.maxSpeechMs) {
        return this.flush();
      }
      return null;
    }

    const rms = computePcmRms(pcmFrame);
    this.lastRms = rms;
    // Ngưỡng động nhạy cao cho micro INMP441 (sau khử nhiễu ESP-SR nền tĩnh chỉ ~1..8)
    // Nền ồn = mức RMS nhỏ nhất trong ~1.5 giây gần nhất (không phụ thuộc vào việc người dùng nói ngay hay không)
    this.recent.push(rms);
    if (this.recent.length > 25) this.recent.shift();
    if (this.recent.length >= 4) this.noiseFloor = Math.min(...this.recent);
    // Ngưỡng thích nghi: cao hơn nền ồn 2.5 lần (không bị chặn 220 như trước nên nền ồn lớn vẫn cắt được câu)
    let dynamicThreshold = Math.max(this.rmsThreshold, Math.min(2500, this.noiseFloor * 2.5));
    // Khi đang nói: khung nhỏ hơn 30% mức giọng trung bình được coi là im lặng, nhưng không vượt quá 50% mức giọng
    if (this.speaking && this.speechLevel > 0) {
      dynamicThreshold = Math.min(Math.max(dynamicThreshold, this.speechLevel * 0.3), this.speechLevel * 0.5);
    }
    const isVoice = rms >= dynamicThreshold;
    if (this.speaking && isVoice) {
      this.speechLevel = this.speechLevel * 0.9 + rms * 0.1;
    }

    if (!this.speaking) {
      this.preRoll.push(pcmFrame);
      if (this.preRoll.length > this.preRollFrames) {
        this.preRoll.shift();
      }

      if (isVoice) {
        this.consecutiveVoiceMs += FRAME_DURATION_MS;
        if (this.consecutiveVoiceMs >= 60) {
          // Bắt đầu thu giọng nói, ghép luôn phần pre-roll trước đó
          this.speaking = true;
          this.speechLevel = rms;
          this.speechFrames = [...this.preRoll];
          this.preRoll = [];
          this.totalSpeechMs = this.speechFrames.length * FRAME_DURATION_MS;
          this.consecutiveSilenceMs = 0;
        }
      } else {
        this.consecutiveVoiceMs = 0;
      }
      return null;
    }

    // Đang trong câu nói
    this.speechFrames.push(pcmFrame);
    this.totalSpeechMs += FRAME_DURATION_MS;

    if (isVoice) {
      this.consecutiveSilenceMs = 0;
    } else {
      this.consecutiveSilenceMs += FRAME_DURATION_MS;
    }

    if (this.consecutiveSilenceMs >= this.silenceMs || this.totalSpeechMs >= this.maxSpeechMs) {
      const effectiveVoiceMs = this.totalSpeechMs - this.consecutiveSilenceMs;
      if (effectiveVoiceMs >= this.minSpeechMs) {
        return this.flush();
      }
      // Quá ngắn (tiếng gõ bàn/tạp âm) -> bỏ qua và lắng nghe tiếp
      this.reset(this.mode);
    }

    return null;
  }

  flush() {
    if (this.speechFrames.length === 0) {
      this.reset(this.mode);
      return null;
    }
    const fullPcm = Buffer.concat(this.speechFrames);
    const currentMode = this.mode;
    this.reset(currentMode);
    if (fullPcm.length < (INPUT_SAMPLE_RATE * 2 * 180) / 1000) {
      return null;
    }
    return fullPcm;
  }
}

/**
 * Đổi tần số lấy mẫu (Resample) mảng Float32 mono sang targetSampleRate (24000 Hz)
 */
export function resampleFloat32Mono(input, srcRate, dstRate = OUTPUT_SAMPLE_RATE) {
  if (!input || input.length === 0) return new Float32Array(0);
  if (srcRate === dstRate) return input;

  const ratio = srcRate / dstRate;
  const outLength = Math.max(1, Math.round(input.length / ratio));
  const output = new Float32Array(outLength);

  for (let i = 0; i < outLength; i++) {
    const srcPos = i * ratio;
    const idx0 = Math.floor(srcPos);
    const idx1 = Math.min(idx0 + 1, input.length - 1);
    const frac = srcPos - idx0;
    output[i] = input[idx0] * (1 - frac) + input[idx1] * frac;
  }
  return output;
}

/**
 * Giải mã MP3 sang Int16Array 24kHz Mono (thuần WebAssembly, không cần cài FFmpeg)
 */
export async function decodeMp3ToInt16Mono24k(mp3Buffer) {
  const decoder = new MPEGDecoder();
  await decoder.ready;
  try {
    const uint8 = mp3Buffer instanceof Uint8Array ? mp3Buffer : new Uint8Array(mp3Buffer);
    const { channelData, samplesDecoded, sampleRate } = decoder.decode(uint8);
    if (!samplesDecoded || !channelData || channelData.length === 0) {
      return new Int16Array(0);
    }

    let mono;
    if (channelData.length === 1) {
      mono = channelData[0].subarray(0, samplesDecoded);
    } else {
      mono = new Float32Array(samplesDecoded);
      const ch0 = channelData[0];
      const ch1 = channelData[1];
      for (let i = 0; i < samplesDecoded; i++) {
        mono[i] = (ch0[i] + ch1[i]) * 0.5;
      }
    }

    const resampled = resampleFloat32Mono(mono, sampleRate, OUTPUT_SAMPLE_RATE);

    // Chuẩn hóa biên độ nhẹ để phát ra loa MAX98357A to, rõ, không rè
    let peak = 0;
    for (let i = 0; i < resampled.length; i++) {
      const abs = Math.abs(resampled[i]);
      if (abs > peak) peak = abs;
    }
    const gain = peak > 0.02 ? Math.min(1.6, 0.88 / peak) : 1.0;

    const pcm16 = new Int16Array(resampled.length);
    for (let i = 0; i < resampled.length; i++) {
      const val = Math.max(-1, Math.min(1, resampled[i] * gain));
      pcm16[i] = val < 0 ? Math.round(val * 32768) : Math.round(val * 32767);
    }
    return pcm16;
  } finally {
    decoder.free();
  }
}

/**
 * Mã hóa mảng Int16Array 24kHz Mono thành danh sách các khung Opus 60ms
 */
export function encodeInt16Mono24kToOpusFrames(pcm16, encoder) {
  if (!pcm16 || pcm16.length === 0) return [];
  const frames = [];
  const totalSamples = pcm16.length;

  for (let offset = 0; offset < totalSamples; offset += OUTPUT_FRAME_SAMPLES) {
    const framePcm = new Int16Array(OUTPUT_FRAME_SAMPLES);
    const remaining = Math.min(OUTPUT_FRAME_SAMPLES, totalSamples - offset);
    framePcm.set(pcm16.subarray(offset, offset + remaining), 0);

    const pcmBytes = Buffer.from(framePcm.buffer, framePcm.byteOffset, framePcm.byteLength);
    const encoded = encoder.encode(pcmBytes, OUTPUT_FRAME_SAMPLES);
    frames.push(Buffer.from(encoded));
  }

  // Thêm 1 khung im lặng cuối câu giúp bộ giải mã I2S trên ESP32 kết thúc êm, không bị tiếng bụp
  const silenceBytes = Buffer.alloc(OUTPUT_FRAME_SAMPLES * 2, 0);
  frames.push(Buffer.from(encoder.encode(silenceBytes, OUTPUT_FRAME_SAMPLES)));

  return frames;
}
