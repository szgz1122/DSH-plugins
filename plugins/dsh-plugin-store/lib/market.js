/**
 * 通知本插件自己的登记路由，把「我们的插件下载源」接进 DSH 官方插件市场的发现页。
 *
 * 不在插件加载事务里直接调用 pluginMarket.setIndexes：那会走 settings.update，
 * 被 loader 判为嵌套 HMR 事务。改为请求本插件的公开路由，让请求处理函数在加载
 * 事务之外完成登记。
 */
export async function announceMarketSource(origin, log, onState) {
  const url = `${origin}/dsh-plugin-store/market/register`
  try {
    const response = await fetch(url, { method: 'POST' })
    const data = await response.json().catch(() => ({}))
    if (!response.ok || data.ok !== true) {
      throw new Error(data.error || `HTTP ${response.status}`)
    }
    const market = data.market || { status: 'registered', url: `${origin}/dsh-plugin-store/market/index.json` }
    onState?.(market)
    log?.(`官方插件发现源已登记：${market.url || ''}`)
  } catch (error) {
    const message = String(error?.message || error)
    onState?.({ status: 'error', error: message })
    log?.(`插件源登记失败：${message}`)
  }
}
