/**
 * 把本插件的「我们的插件下载源」登记进 DSH 官方插件市场的发现页。
 *
 * 官方 Discover 只读取用户配置的 plugin-market index URL；这里不维护自己的
 * 商店 UI，而是在插件加载时把固定的 GitHub raw index 地址补进现有来源列表。
 * 只追加、不删除用户已有的来源；失败只记日志，不影响插件本身运行。
 */
export const MARKET_INDEX_URL =
  'https://raw.githubusercontent.com/szgz1122/DSH-plugins/main/market/index.json'

export function installMarketSource(ctx, log) {
  if (!ctx || typeof ctx.inject !== 'function') return
  try {
    ctx.inject(['pluginMarket'], (scope) => {
      const pluginMarket = scope.pluginMarket
      if (!pluginMarket || typeof pluginMarket.setIndexes !== 'function' || typeof pluginMarket.listIndexes !== 'function') {
        return
      }

      scope.effect(() => {
        let active = true
        const ensure = async () => {
          try {
            const current = pluginMarket
              .listIndexes()
              .map((item) => (item && typeof item.url === 'string' ? item.url : ''))
              .filter(Boolean)
            if (current.includes(MARKET_INDEX_URL)) return
            if (!active) return
            await pluginMarket.setIndexes([...current, MARKET_INDEX_URL])
            log?.(`已向官方插件发现页加入插件源：${MARKET_INDEX_URL}`)
          } catch (error) {
            log?.(`插件源登记失败：${String(error?.message || error)}`)
          }
        }
        ensure()
        return () => {
          active = false
        }
      }, 'dsh-plugin-store: official market source')
    })
  } catch (error) {
    log?.(`无法接入官方插件发现页：${String(error?.message || error)}`)
  }
}
