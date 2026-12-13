import { pino } from 'pino'
import { createStream } from 'rotating-file-stream'

/** Shim logs go to stderr: stdout is the MCP transport. */
export const stderrLogger = (name: string) => pino({ name, base: { pid: process.pid } }, pino.destination(2))

/** File logs in the data dir (broker.log by default), rotated at 1 MB, three files kept. */
export const fileLogger = (name: string, dir: string, file = 'broker.log') =>
  pino({ name, base: { pid: process.pid } }, createStream(file, { path: dir, size: '1M', maxFiles: 3 }))
