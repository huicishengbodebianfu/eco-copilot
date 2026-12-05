#!/usr/bin/env python3
"""WAV -> 8bit/16kHz C 数组（音频样本，供 audio_play_custom 使用）。
用法: python wav2c.py input.wav output.c [--max-sec 30]
输出: 生成 g_custom_audio[] 与 g_custom_audio_len（audio_samples.c）。"""
import sys, wave, struct

TARGET_RATE = 16000

def resample_to_16k(samples, rate_in):
    """线性插值重采样到 16kHz（固件 PWM 路径固定 16k，Low-项修复）。"""
    if rate_in == TARGET_RATE or not samples:
        return samples
    out_n = int(len(samples) * TARGET_RATE / rate_in)
    out = []
    for i in range(out_n):
        pos = i * rate_in / TARGET_RATE
        i0 = int(pos)
        i1 = min(i0 + 1, len(samples) - 1)
        frac = pos - i0
        out.append(int(samples[i0] * (1 - frac) + samples[i1] * frac))
    return out

def wav_to_samples(path, max_sec=30):
    with wave.open(path, 'rb') as w:
        ch, sw, rate, n = w.getnchannels(), w.getsampwidth(), w.getframerate(), w.getnframes()
        if sw != 2: raise SystemExit('仅支持 16-bit WAV')
        raw = w.readframes(n)
    n = min(n, rate * max_sec)
    out = []
    for i in range(n):
        off = i * ch * sw
        v = struct.unpack_from('<h', raw, off)[0]      # 取第一声道
        u = v / 32768.0                                  # -1..1
        out.append(int(128 + u * 127))                   # 0..255，128=中点
    return resample_to_16k(out, rate), TARGET_RATE

def emit(out_path, samples, rate):
    with open(out_path, 'w', encoding='utf-8') as f:
        f.write('// 由 wav2c.py 生成，勿手改\n')
        f.write('#include "audio_samples.h"\n')
        f.write('const uint8_t g_custom_audio[] = {\n')
        for i in range(0, len(samples), 16):
            f.write('    ' + ','.join(str(x) for x in samples[i:i+16]) + ',\n')
        f.write('};\n')
        # 长度用 sizeof 编译期绑定数组尺寸：手改数组也不会出现 fill 越界读
        f.write('const uint32_t g_custom_audio_len = sizeof(g_custom_audio);'
                '  /* %d samples @ %d Hz */\n' % (len(samples), rate))

if __name__ == '__main__':
    if len(sys.argv) < 3:
        raise SystemExit('用法: wav2c.py <input.wav> <output.c> [--max-sec N]')
    max_sec = 30
    if '--max-sec' in sys.argv:
        max_sec = int(sys.argv[sys.argv.index('--max-sec') + 1])
    samples, rate = wav_to_samples(sys.argv[1], max_sec)
    emit(sys.argv[2], samples, rate)
    print('ok: %d samples @ %d Hz -> %s' % (len(samples), rate, sys.argv[2]))
