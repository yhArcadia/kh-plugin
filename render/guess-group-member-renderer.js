/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-08-28 23:27:07
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-12-18 23:35:11
 * @FilePath: /kh-plugin/render/guess-group-member-renderer.js
 * @Description: 渲染猜群员的图片
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

import { getSharp } from '../utils/sharp-loader.js'

const clamp = (value, min, max) => Math.max(min, Math.min(max, value))

export function randomCropCenter(imageWidth, imageHeight, cropSide) {
  const width = Math.min(imageWidth, Math.max(1, Math.round(cropSide)))
  const height = Math.min(imageHeight, Math.max(1, Math.round(cropSide)))
  return {
    centerX: width / 2 + Math.random() * (imageWidth - width),
    centerY: height / 2 + Math.random() * (imageHeight - height)
  }
}

export function cropBounds(game) {
  const side = Math.max(1, Math.round(game.cropSide))
  const width = Math.min(game.imageWidth, side)
  const height = Math.min(game.imageHeight, side)
  return {
    left: Math.round(clamp(game.centerX - width / 2, 0, game.imageWidth - width)),
    top: Math.round(clamp(game.centerY - height / 2, 0, game.imageHeight - height)),
    width,
    height
  }
}

export async function renderCrop(game) {
  const sharp = await getSharp()
  return sharp(game.avatar)
    .pipelineColourspace('srgb')
    .extract(cropBounds(game))
    .resize({ width: 360, withoutEnlargement: false })
    .webp({ quality: 92 })
    .toBuffer()
}

async function buildMosaicPipeline(sharp, avatar, blocks = 10) {
  const { data, info } = await sharp(avatar)
    .pipelineColourspace('srgb')
    .resize(blocks, blocks, { fit: 'cover' })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true })
  return sharp(data, { raw: info })
    .pipelineColourspace('srgb')
    .resize(360, 360, { kernel: 'nearest' })
    .blur(1.5)
}

async function buildMosaicRaw(sharp, avatar, blocks = 10) {
  return (await buildMosaicPipeline(sharp, avatar, blocks))
    .png()
    .toBuffer()
}

export async function renderMosaic(game, blocks = 10) {
  const sharp = await getSharp()
  return (await buildMosaicPipeline(sharp, game.avatar, blocks))
    .webp({ quality: 90 })
    .toBuffer()
}

export async function renderCropWithMosaic(game, blocks = 10) {
  const sharp = await getSharp()
  const [cropPng, mosaicPng] = await Promise.all([
    sharp(game.avatar)
      .pipelineColourspace('srgb')
      .extract(cropBounds(game))
      .resize(360, 360, { fit: 'fill', withoutEnlargement: false })
      .png()
      .toBuffer(),
    buildMosaicRaw(sharp, game.avatar, blocks)
  ])
  return sharp({
    create: {
      width: 732,
      height: 360,
      channels: 4,
      background: { r: 31, g: 35, b: 41, alpha: 1 }
    }
  })
    .composite([
      { input: cropPng, left: 0, top: 0 },
      { input: mosaicPng, left: 372, top: 0 }
    ])
    .webp({ quality: 92 })
    .toBuffer()
}

function rgbToHsl(r, g, b) {
  const red = r / 255
  const green = g / 255
  const blue = b / 255
  const max = Math.max(red, green, blue)
  const min = Math.min(red, green, blue)
  const delta = max - min
  const lightness = (max + min) / 2
  const saturation = delta === 0 ? 0 : delta / (1 - Math.abs(2 * lightness - 1))
  let hue = 0
  if (delta !== 0) {
    if (max === red) hue = ((green - blue) / delta) % 6
    else if (max === green) hue = (blue - red) / delta + 2
    else hue = (red - green) / delta + 4
    hue = (hue * 60 + 360) % 360
  }
  return { hue, saturation, lightness }
}

function hueLabel(hue, lightness) {
  if (hue < 15 || hue >= 345) return lightness > 0.65 ? '粉红系' : '红色系'
  if (hue < 42) return '暖橙/棕系'
  if (hue < 68) return '暖黄/金系'
  if (hue < 160) return '绿色系'
  if (hue < 200) return '青蓝系'
  if (hue < 255) return '蓝色系'
  if (hue < 295) return '紫色系'
  return '粉紫/玫红系'
}

export async function describeAvatarColor(avatarBuffer) {
  if (!avatarBuffer) return ''
  try {
    const sharp = await getSharp()
    const { data, info } = await sharp(avatarBuffer)
      .pipelineColourspace('srgb')
      .resize(48, 48, { fit: 'cover' })
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true })

    let opaqueCount = 0
    let colorfulCount = 0
    let lightnessSum = 0
    const buckets = new Map()

    for (let i = 0; i < data.length; i += info.channels) {
      const [red, green, blue, alpha = 255] = data.subarray(i, i + info.channels)
      if (alpha < 180) continue
      opaqueCount++
      const { hue, saturation, lightness } = rgbToHsl(red, green, blue)
      lightnessSum += lightness
      if (saturation < 0.16 || lightness < 0.13 || lightness > 0.89) continue
      colorfulCount++
      const key = `${Math.round(hue / 12) * 12}:${Math.round(saturation * 8)}:${Math.round(lightness * 8)}`
      const score = saturation * (0.6 + Math.min(lightness, 1 - lightness))
      const bucket = buckets.get(key) || { score: 0, red: 0, green: 0, blue: 0, weight: 0 }
      bucket.score += score
      bucket.red += red * score
      bucket.green += green * score
      bucket.blue += blue * score
      bucket.weight += score
      buckets.set(key, bucket)
    }

    if (!opaqueCount) return ''
    const avgL = lightnessSum / opaqueCount
    const colorfulRatio = colorfulCount / opaqueCount
    const dominant = [...buckets.values()].sort((a, b) => b.score - a.score)[0]

    if (colorfulRatio < 0.15 || !dominant?.weight) {
      if (avgL < 0.35) return '头像主色调偏暗/黑灰系'
      if (avgL > 0.72) return '头像主色调偏亮/白灰系'
      return '头像主色调偏黑白/低饱和灰阶系'
    }

    const { hue, lightness } = rgbToHsl(
      dominant.red / dominant.weight,
      dominant.green / dominant.weight,
      dominant.blue / dominant.weight
    )
    const base = `头像主色调偏${hueLabel(hue, lightness)}`
    if (avgL < 0.32) return `${base}（整体偏暗）`
    if (avgL > 0.74) return `${base}（整体偏亮）`
    return base
  } catch {
    return ''
  }
}

function isStrictlyContained(inner, outer) {
  const innerRight = inner.left + inner.width
  const innerBottom = inner.top + inner.height
  const outerRight = outer.left + outer.width
  const outerBottom = outer.top + outer.height
  const included = inner.left >= outer.left && inner.top >= outer.top && innerRight <= outerRight && innerBottom <= outerBottom
  return included && (inner.left > outer.left || inner.top > outer.top || innerRight < outerRight || innerBottom < outerBottom)
}

function setPixelRed(data, info, x, y) {
  if (x < 0 || y < 0 || x >= info.width || y >= info.height) return
  const offset = (y * info.width + x) * info.channels
  data[offset] = 255
  data[offset + 1] = 45
  data[offset + 2] = 45
  data[offset + 3] = 255
}

function drawRedFrame(data, info, bounds) {
  const x1 = clamp(bounds.left, 0, info.width - 1)
  const y1 = clamp(bounds.top, 0, info.height - 1)
  const x2 = clamp(bounds.left + bounds.width - 1, 0, info.width - 1)
  const y2 = clamp(bounds.top + bounds.height - 1, 0, info.height - 1)
  for (let x = x1; x <= x2; x++) {
    setPixelRed(data, info, x, y1)
    setPixelRed(data, info, x, y2)
  }
  for (let y = y1; y <= y2; y++) {
    setPixelRed(data, info, x1, y)
    setPixelRed(data, info, x2, y)
  }
}

export async function renderReveal(game) {
  const sharp = await getSharp()
  const { data, info } = await sharp(game.avatar)
    .pipelineColourspace('srgb')
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true })
  const shownBounds = game.shownBounds?.length ? game.shownBounds : [cropBounds(game)]
  // 所有展示过的区域组成亮区并集；并不只高亮最后一张提示图。
  for (let y = 0; y < info.height; y++) {
    for (let x = 0; x < info.width; x++) {
      const visible = shownBounds.some(bounds => x >= bounds.left && x < bounds.left + bounds.width && y >= bounds.top && y < bounds.top + bounds.height)
      if (visible) continue
      const offset = (y * info.width + x) * info.channels
      data[offset] = Math.round(data[offset] * 0.41)
      data[offset + 1] = Math.round(data[offset + 1] * 0.41)
      data[offset + 2] = Math.round(data[offset + 2] * 0.41)
    }
  }
  // 仅在一个范围完整包含另一个范围时，给较小范围加 1px 红框；相交但不包含不画框。
  const framed = new Set()
  for (let i = 0; i < shownBounds.length; i++) {
    for (let j = 0; j < shownBounds.length; j++) {
      if (i !== j && isStrictlyContained(shownBounds[i], shownBounds[j])) framed.add(i)
    }
  }
  for (const index of framed)
    drawRedFrame(data, info, shownBounds[index])
  return sharp(data, { raw: info })
    .pipelineColourspace('srgb')
    .resize({ width: 640, withoutEnlargement: true })
    .webp({ quality: 92 })
    .toBuffer()
}