import fs from 'node:fs'

if (!global.segment) {
  global.segment = (await import('oicq')).segment
}

// 只留错误日志；正常加载不刷屏（需要排查时把级别调到 debug）
logger.debug(logger.yellow('- 正在载入 MY-PLUGIN-LATALE-OCR'))

const appsDir = './plugins/my-plugin-latale-ocr/apps'
const files = fs.existsSync(appsDir) ? fs.readdirSync(appsDir).filter((file) => file.endsWith('.js')) : []

const ret = await Promise.allSettled(files.map((file) => import(`./apps/${file}`)))

const apps = {}
for (const [index, file] of files.entries()) {
  const name = file.replace('.js', '')
  if (ret[index].status !== 'fulfilled') {
    logger.error(`载入插件错误：${logger.red(name)}`)
    logger.error(ret[index].reason)
    continue
  }
  const mod = ret[index].value
  apps[name] = mod.default || mod[Object.keys(mod)[0]]
}

export { apps }
