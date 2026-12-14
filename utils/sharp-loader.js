/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-08-28 23:00:47
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-12-14 18:46:49
 * @FilePath: /kh-plugin/utils/sharp-loader.js
 * @Description: sharp 加载器
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */
let sharpModulePromise

export async function loadSharp () {
  if (!sharpModulePromise) {
    sharpModulePromise = import('sharp').then(module => module.default || module).catch(error => {
      sharpModulePromise = null
      error.code = 'KH_SHARP_UNAVAILABLE'
      throw error
    })
  }
  return sharpModulePromise
}

export async function getSharp () {
  try {
    return await loadSharp()
  } catch (error) {
    if (error?.code === 'KH_SHARP_UNAVAILABLE') {
      throw new Error('此功能需要安装 sharp 依赖，请在插件目录执行：pnpm install sharp')
    }
    throw error
  }
}