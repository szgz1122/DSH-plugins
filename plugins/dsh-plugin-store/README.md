# dsh-plugin-store · 官方插件发现源接入

**中文名 / Chinese name：** 插件源接入（dsh-plugin-store）
**English name：** DSH Plugin Source

**中文简介：** v0.4.2 起，本插件不再注入标题栏的「插件商店 / 插件管理 / 配置迁移 / 演示 DEMO」按钮，只做一件事：把我们的插件下载源注册进 DSH 官方「插件管理 → 发现」页，让官方安装器直接列出、安装和更新我们的插件。
**English description：** Since v0.4.2 this plugin no longer injects the title-bar store/manager/migration/demo buttons. It only registers our plugin download source in DSH’s built-in **Plugins → Discover** page, so the official installer can list, install and update our plugins.

**状态 / Status：** 可用 / Active
**版本 / Version：** 0.4.2

## 工作方式 / How it works

1. 插件启动时通过 `ctx.inject(['pluginMarket'])` 等待官方插件市场服务；
2. 读取当前已配置的 Discover 来源（`pluginMarket.listIndexes()`）；
3. 如果还没有我们的来源，就把本插件提供的本地索引路由追加进去：

```text
http://<DSH 本机地址>/dsh-plugin-store/market/index.json
```

4. 索引文件随插件打包在 `market/index.json`，格式是 DSH 官方 `dsh-plugin-market-index` format 1，指向 `DSH-plugins` 仓库中各插件的 Git 源码目录；
5. 官方 Discover 页面负责搜索、展示、安装和安装状态判断，本插件不再提供自己的商店或管理器 UI。

## 安装 / Install

用 DSH 官方安装器把本目录作为本地目录安装：

```powershell
dsh plugin --profile desktop add "link:<本目录绝对路径>"
```

安装后重启/刷新 DSH。插件会自动出现在官方「插件管理 → 发现」里（来源标题为「DSH 自研插件源」）。

## 说明 / Notes

- 旧版（0.3.x）的标题栏按钮、浏览器商店/管理器、配置迁移和演示视频 UI 已移除；插件现在是纯 Host 半侧。
- 本目录不再包含 `assets/demo.mp4`（174 MB 演示视频不进 Git）；它只存在于旧版本/本地打包中。
- 如果官方插件市场服务未启用，插件会静默跳过来源登记，不影响 DSH 启动。
- 官方 Discover 的来源列表是用户的配置；用户手动移除我们的来源后，下次插件加载会再次补回。

## 源仓库 / Source repository

- 插件合集：<https://github.com/szgz1122/DSH-plugins>
- 索引：本插件内置 `market/index.json`，通过 `/dsh-plugin-store/market/index.json` 提供；仓库里的 `market/index.json` 是同一份参考。
