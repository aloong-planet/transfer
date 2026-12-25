# CONTEXT.md — 领域词汇表

> 目的:让每个新开的 agent 上下文不重读全部代码就说对话、不发明错误的同义词。
> 只管「话怎么说」;系统怎么设计见 [DESIGN.md](DESIGN.md),决策轨迹见 [adr/](adr/)。

## Language(术语)

**announce**: 设备通过 UDP 主动宣告自己存在的报文(LocalSend 协议),同时发**多播**(224.0.0.167)与**子网定向广播**(按接口 netmask 计算,如 /24 下的 192.168.3.255)双通道(见 ADR-0006)。
_Avoid_: "心跳"、"beacon"——项目里只叫 announce。

**register(发现回应)**: 收到对方 announce 后,走 `POST /register` **定向 TCP** 回应对方。是"发现回应",不是注册账号(见 ADR-0005)。
_Avoid_: "回应包"——回应不走 UDP 多播(旧实现已废弃)。

**fingerprint**: 本机自签名证书的 SHA-256,设备的**唯一稳定标识**,跨重启不变。全 app 引用设备一律用它(IP/端口/名字都会变)。见 ADR-0002。

**TOFU pinning**: HTTPS 自签证书 + 首次信任后指纹固定的校验模型(见 ADR-0004)。
_Avoid_: "证书校验"——我们不走 CA 链。

**prepare-upload**: LocalSend 协议的传输入口。**文本消息也是 fileType=text 的"文件",正文放 `preview` 字段,只走 prepare-upload、不走 upload**。

**文本消息**: 随协商请求送达、不占用传输通道的文字(fileType=text 的"文件",见 prepare-upload)。超过发送上限的文字不是文本消息,而是作为 `.txt` 的普通文件消息发送(上限与规则见 transfer-chat spec 的 E 节)。

**自动接收**: 针对**文件**的可配置开关 + 大小阈值,默认关(全部文件需确认);开启后 `size ≤ 阈值` 自动收。**文本消息不受此开关限制,始终自动接收**。

**等待连接(waiting)**: 连接断开后两端都留着、等连上就从接收方已有的字节接着传的文件传输(transfer-chat::REQ-012)。不是接收方等用户点接收的待确认请求(状态 `pending`)。
_Avoid_: 暂停(用户不能暂停传输)

**发送道(lane)**: 发送方对一台设备排队发送的两路之一:文本道只走文本消息,附件道走其余一切以文件发出的发送,以文件发出的长文本也在内(transfer-chat::REQ-016)。不是接收方的单会话锁:文本消息不占那把锁。
_Avoid_: 线程(两路是排队规则,不是线程)、发送队列(每台设备有两路)

**备注(远端设备别名)**: 用户给发现到的设备起的自定义名,按 fingerprint 存 `settings.json` 的 `deviceAliases`,**永久保留**(离线/真删不清)。合并在 **main 侧**做,设备列表与已接收文件列表各合并一次,renderer 无感。
_Avoid_: 与"本机名"混淆——`device:setAlias` 改**本机名**(identity.json),`device:setRemoteAlias` 才是改远端备注,两者无关。

**alias / defaultAlias / hasCustomAlias**: `alias` = 合并后的**显示名**(备注优先);`defaultAlias` = 对端广播的原始默认名;`hasCustomAlias` = main 显式下发的布尔。
_Avoid_: 用 `alias !== defaultAlias` 判断"有无备注"——备注可以与默认名相同,必须用 `hasCustomAlias`。

**应用更新(app update)**: 比正在运行的版本新、且属于这份安装所在渠道的 GitHub 发布(app-update::US-004)。不是安装它的那个动作。
_Avoid_: 新版本(未必属于本渠道)

**更新包**: 已安装的 app 自己下载来更新自己的文件(mac-distribution::REQ-007)。不是人从官网下载的安装包:两者文件名不同,只有安装包计入下载次数。
_Avoid_: 安装包

**overlay**: 截图选区窗口。懒建后**常驻复用**,只 hide/show 不重建;会变的状态(如语言)靠加载时注初值 + 广播事件热更(见 ADR-0009)。
_Avoid_: "每次打开重新加载"——错误假设,曾因此出 bug。

**sent-images**: userData 下存发送截图副本的**内部目录**,不暴露给用户;设置里只展示**接收文件夹**。

**接收文件夹**: 收到的文件落盘的位置,用户可在设置里选定;未选定时即系统下载目录。

**userData**: 统一目录名 `Transfer`(`app.setName`,dev 与打包版一致)。多实例测试用 `TRANSFER_USERDATA` 环境变量 override(显式 setPath,优先级高于 name 推导)。

**app:// scheme**: 生产环境渲染页/overlay 用自定义 privileged scheme `app://` 加载(替代 `file://`,根治启动慢,见 ADR-0007)。

## Flagged ambiguities(已消解的歧义)

- **"回应"**:曾指 UDP 多播回包,现指 HTTP `POST /register` 定向回应,旧含义作废(ADR-0005)。
- **"alias"**:不带限定词时指**显示名**;改"本机名"与改"远端备注"是两个不同 IPC(见上)。
- **"扫网段"**:被明确禁止的方案(像横向扫描、触发企业 EDR),不是"广播"的同义词(ADR-0006)。
