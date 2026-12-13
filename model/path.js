import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

/** 插件根目录（plugins/my-plugin-latale-ocr） */
export const pluginRoot = path.join(__dirname, '..')

/** 仓库根目录（Yunzai 根目录） */
export const rootPath = process.cwd()

/** 插件内资源目录 */
export const resourcesPath = path.join(pluginRoot, 'resources')
