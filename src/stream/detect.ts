import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { config } from '../config.ts'

const run = promisify(execFile)

/** Encode a couple of frames of test pattern to prove an encoder really works. */
async function encoderWorks(encoder: string): Promise<boolean> {
  try {
    await run(
      config.ffmpeg,
      [
        '-hide_banner', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=30',
        '-frames:v', '5',
        '-c:v', encoder,
        '-f', 'null', '-',
      ],
      { timeout: 30_000, windowsHide: true },
    )
    return true
  } catch {
    return false
  }
}

/**
 * Pick a hardware encoder at startup.
 *
 * `ffmpeg -encoders` only reports what the binary was compiled with, which says
 * nothing about whether the hardware or driver is actually usable -- an NVENC
 * encoder can be listed and still fail on a driver too old for its API version.
 * The only reliable test is to encode something.
 */
export async function detectHwaccel(): Promise<'qsv' | 'nvenc' | 'none'> {
  if (await encoderWorks('h264_qsv')) return 'qsv'
  if (await encoderWorks('h264_nvenc')) return 'nvenc'
  return 'none'
}

export async function ffmpegAvailable(): Promise<boolean> {
  try {
    await run(config.ffmpeg, ['-version'], { timeout: 10_000, windowsHide: true })
    return true
  } catch {
    return false
  }
}
