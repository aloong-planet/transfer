# 运维手册(ops)

**当前流程怎么操作**——命令、配置项、凭据语义、失败判读。换机、换证书、重建基础设施、排查发布失败时的唯一可查处。

分类与维护方式见 [ADR-0015](../adr/0015-ops-runbooks-as-fifth-doc-class.md):

- **就地更新**,不追加不归档——流程变了就改它。**过时的手册比没有手册更有害**;改流程的 PR 必须同步改这里。
- **与 ADR 的分工**:ADR 记 why(为什么正式版必须公证),本目录记 how(公证失败时逐条验证的命令序列)。两者互不替代。
- **新增此类文档一律放本目录**,不放 `docs/` 根目录。

| 手册 | 覆盖 |
|---|---|
| [mac-signing.md](mac-signing.md) | 证书导出、GitHub Secrets 语义、两条打包入口命令与构建内的 .app 公证钩子、CI 四档; launch inputs: the packaging check, what a local packaging does, hand checks on a real package |
| [dmg-notarization-pipeline.md](dmg-notarization-pipeline.md) | 逐 DMG 公证与验证命令序列、失败判读、tag 形态与发布门禁 |
| [mas-submission.md](mas-submission.md) | Mac App Store 线:与 DMG 线的差异对照、凭据、打包与六项产物验收、上传工具现状、沙盒行为该在哪验 |
| [pages-deploy-guide.md](pages-deploy-guide.md) | Cloudflare Pages 项目 `transfer-org`:由 aloong-planet-home 的 Deploy workflow 部署,项目与域名由 infra 管理,验证与常见坑 |
| [cn-mirror-deploy.md](cn-mirror-deploy.md) | 国内镜像 `transfer.aloongplanet.com.cn`:部署命令、服务器形态、备案号注入、CORS 验证与排查 |
| [r2-setup-guide.md](r2-setup-guide.md) | R2 开通、Token 最小权限、四个 secret 的语义 |
| [download-statistics.md](download-statistics.md) | 下载统计口径定义、状态文件 schema、Cloudflare Analytics Token 与 R2 CORS 配置 |
| [electron-security.md](electron-security.md) | The Electron security checklist, item by item: Transfer's status, what holds it, and when to update it |
| [site-assets.md](site-assets.md) | The website's screenshot and icon: the command that sends them to the website repository as a pull request, and what it checks |
| [ios-build.md](ios-build.md) | The iPhone app: building, installing on a phone, TestFlight, its tests, and the entitlements Apple grants on request |
