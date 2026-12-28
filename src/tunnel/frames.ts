/** 统一多路复用隧道协议的二进制数据帧编解码（Node 服务端侧）。 */

export const STREAM_HEADER_BYTES = 4;
export const MAX_STREAM_ID = 0xffffffff;

export interface DecodedDataFrame {
  streamId: number;
  payload: Buffer;
}

export function isValidStreamId(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= MAX_STREAM_ID
  );
}

/** 二进制数据帧：[4 字节大端 streamId][payload]。 */
export function encodeDataFrame(streamId: number, payload: Uint8Array): Buffer {
  if (!isValidStreamId(streamId)) throw new RangeError('invalid stream id');
  const frame = Buffer.allocUnsafe(STREAM_HEADER_BYTES + payload.byteLength);
  frame.writeUInt32BE(streamId, 0);
  frame.set(payload, STREAM_HEADER_BYTES);
  return frame;
}

/** 不足 4 字节返回 null；streamId 为 0 时抛 RangeError，由调用方按连接级协议错误处理。 */
export function decodeDataFrame(frame: Uint8Array): DecodedDataFrame | null {
  if (frame.byteLength < STREAM_HEADER_BYTES) return null;
  const view = new DataView(frame.buffer, frame.byteOffset, STREAM_HEADER_BYTES);
  const streamId = view.getUint32(0, false);
  if (!isValidStreamId(streamId)) throw new RangeError('invalid stream id');
  return { streamId, payload: Buffer.from(frame.buffer, frame.byteOffset + STREAM_HEADER_BYTES, frame.byteLength - STREAM_HEADER_BYTES) };
}
