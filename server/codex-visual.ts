// Native CUA image content blocks from DSH cua_run_code's inspect(image).
//
// The tool result content carries a durable { type: 'image', attachment }
// block. The program-only screenshot path, encoded bytes and filesystem path
// never enter a summary, a log entry or a technical report.

import { BridgeError } from './diagnostics.js'

export type CodexCuaImageBlock = {
  type: 'image'
  attachment: Record<string, unknown> & { attachmentId: string }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function finiteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

/**
 * Read one native CUA image content block. Only the declared image attachment
 * reference is copied: unrelated (potentially path-bearing) fields are
 * dropped, and a block without a durable attachment id is not an image.
 */
export function readCuaImageBlock(value: unknown): CodexCuaImageBlock | undefined {
  if (!isRecord(value) || value.type !== 'image' || !isRecord(value.attachment)) return undefined
  const source = value.attachment
  if (typeof source.attachmentId !== 'string' || source.attachmentId.length === 0
      || source.attachmentId.length > 512) return undefined
  const attachment: Record<string, unknown> = { attachmentId: source.attachmentId }
  if (typeof source.mediaType === 'string') attachment.mediaType = source.mediaType
  if (finiteNumber(source.bytes)) attachment.bytes = source.bytes
  if (finiteNumber(source.width)) attachment.width = source.width
  if (finiteNumber(source.height)) attachment.height = source.height
  if (typeof source.name === 'string') attachment.name = source.name
  if (isRecord(source.originalDimensions)
      && finiteNumber(source.originalDimensions.width)
      && finiteNumber(source.originalDimensions.height)) {
    attachment.originalDimensions = {
      width: source.originalDimensions.width,
      height: source.originalDimensions.height,
    }
  }
  return { type: 'image', attachment: attachment as CodexCuaImageBlock['attachment'] }
}

export function isCuaImageBlock(value: unknown): value is CodexCuaImageBlock {
  return readCuaImageBlock(value) !== undefined
}

/** All native image content blocks in a ToolExecutionResult (or a content array). */
export function cuaImageBlocks(result: unknown): CodexCuaImageBlock[] {
  const content = Array.isArray(result)
    ? result
    : isRecord(result) && Array.isArray(result.content) ? result.content : []
  const blocks: CodexCuaImageBlock[] = []
  for (const block of content) {
    const image = readCuaImageBlock(block)
    if (image !== undefined) blocks.push(image)
  }
  return blocks
}

/** Refuse a stage result that has no real native image content block. */
export function requireCuaImageBlock(value: unknown, stage: string): CodexCuaImageBlock {
  const image = readCuaImageBlock(value)
  if (image === undefined) throw new BridgeError('codexWindowOutput', stage)
  return image
}
