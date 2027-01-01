# 会话空闲超时把正在传的大文件掐掉(而且是静默的)

## 症状

用户看到的是**两端说法不一致**:发送方那条消息显示"已发送",接收方那条消息**永远停在传输中**,重启 app 才消失。文件其实已经完整落在下载目录里了。

没有任何报错,日志里也没有异常——`upload` 返回的是 200。

触发条件:**单个文件的传输体耗时超过 30 秒**。换算成大小就是 30 秒 × 链路带宽:千兆有线约 3GB、Wi-Fi 5 约 750MB、弱 Wi-Fi 约 300MB。所以小文件一切正常,大到一定程度才开始出问题,而"多大算大"随网速变——这也是它长期没被认出是同一个 bug 的原因之一。

## 根因

接收方的会话有个 30 秒空闲超时,由每 5 秒一次的 `sweep` 推进。而**空闲计时器在传输体流动期间从不刷新**:`lastActivity` 只在四个地方写入——建会话、用户点接受、upload 请求**到达**、文件**落盘完成**。四个都是请求边界,**没有一个落在"正在传"那段窗口里**。

于是传输超过 30 秒 → 会话被当作空闲清掉 → 落盘完成后 `markReceived` 发现会话已不在,按设计**不触发**完成回调(那条设计本来是为了防"取消之后误报完成")→ 接收方那条消息再没人去改它的状态。

而 `upload` 路由此时已经把文件写完了,照常回 200,发送方于是显示成功。

**观念上的根因**:把"传了多久"当成了失败判据。慢不等于断。同一个错误在这个项目里犯过两次——早先建连超时误杀大文件上传的空闲期(见 [send-connect-timeout.md](send-connect-timeout.md) 的"回归红线"),那次被发现了;会话级这次没有,因为它不报错。

顺带一提,常量上的注释写着「传输空闲超时:任一 upload 有字节即 reset」——**描述的是本该有的行为,实现里从来没有**。注释比实现更接近正确,反而让人读代码时不会起疑。

## 现有检查为什么没拦住

两层都拦不住,原因不同:

1. **所有传输测试都是本地环回的快速传输**,几十毫秒就完事,**永远碰不到 30 秒阈值**。测试覆盖率再高也没用——它们跑的输入根本不在出问题的那个区间里。
2. **故障是静默的**:没有异常、没有非 200、文件内容也对。当时的集成测试断的是"文件收到了吗、内容对不对",**没有一条断言看完成回调有没有被调**。就算测试用例真的跑够 30 秒,按当时的断言口径它照样会绿。

第 2 条比第 1 条更值得记:**只断"结果对不对"而不断"状态机走到位没有",会漏掉一整类"事情做完了但没人知道"的故障。**

## 做法

- 给会话加按字节刷新的 `touch`,在 upload 的进度回调里调用(见 ADR-0020)。
- **幂等重传那条路径也要**:它把 body 直接丢弃、不走落盘逻辑,是一条独立路径,正向用例照不到。丢弃一个大文件同样耗时,同样会拖到超时,而受害的是**同会话里其他还没收的文件**(token 随会话消失 → 403)。
- 把超时语义整体从"总时长"改成"空闲"(ADR-0020),并把两端阈值的序关系锁进护栏测试。

## 走过的死路 / 差点写错的地方

- **一度以为 `bodyLimit: 1GB` 是文件大小上限**。读 fastify 源码坐实:它只在 `parseAs: 'string'|'buffer'` 的解析器里生效,而 upload 用的是把裸流交出去的 `'*'` 解析器,**这个限制对它根本不生效**。它是 JSON 路由的兜底,不是文件上限。
- **在发送端加过一句 `req.on('finish', () => idle.touch())`,并写了注释说它修好了小文件被自己掐断的问题——那条归因是错的**。body 交完即最后一次 chunk 被接受,两个时刻几乎重合,这次刷新不会延长任何预算。已删除。教训:验证了"现象存在"不等于验证了"这行代码修好了它"。
- **第一版针对幂等重传的测试一次就绿,但那是假绿**:服务端在 body 丢弃完成之前就回了 200,用例 `await` 那个请求会立刻返回,后台丢弃才刚开始,**"丢弃耗时超过阈值"这个前提根本没成立**。改成不 `await`、自己等过阈值再验,才真红。判据永远是那一条:说得出这个用例里哪个输入把执行带进了目标分支。
- **发送端的"有动静"信号比想象的粗**。原以为每个 chunk 都会刷新,实测不是:`pipe` 在 `write()` 返回 false 后暂停,而 `drain` 要等用户态缓冲**整个清空**才触发。本地环回一次吞下约 1.4MB 才暂停,之后 4.4 秒一次都没刷新。定阈值时按"已缓冲字节 ÷ 对端消费速率"估,不能按 chunk 估。

## 一道防御

`src/main/transfer/session-idle.test.ts` 三条:传输体长于阈值仍要收完、幂等重传丢弃期间不连坐、**以及反向那条**——真的没有字节流动时会话仍必须被清理(少了它,"修好误判"很容易滑成"把闸拆了",而两者在正向用例上表现完全一样)。

配套的还有 `protocol.test.ts` 里两端阈值的序关系护栏。三条都做过变异检验。

## Later: the time after the last byte

The bytes refresh the timer while they flow. After the last one has come the receiver still writes what it has in memory, closes the file, quarantines it and gives it its name, and that time counted as idle too. It is milliseconds on a local disk; in a receive folder on a slow network drive it can pass 30 seconds (reasoned, not measured on one).

| Transfer | What happened then |
|---|---|
| Desktop, the sender resumes | The transfer went waiting, the file landed all the same and the upload answered 200: the sender showed it as delivered, the receiver as waiting. A day later the receiver showed it as interrupted **and deleted the whole file**. |
| Desktop, the sender does not resume | The file was deleted while it was being put in place, or right after: in the second case the sender had its 200. |
| Desktop, the sender asks how much is held meanwhile | The answer was 0 bytes, so it sent everything again beside the file being put in place. |
| iPhone | Everything is local there, but the app can leave the network in that moment. The whole file was deleted while the transfer waited with the count of bytes of an earlier stop. The sender went on from that count, and the file came out **with zeros up to there, its checksum fulfilled**, since the checksum goes on in memory from the bytes that had once been written. |

It came to light while the flaky resume tests were taken apart ([test-timing-under-load.md](test-timing-under-load.md)): a red case showed `waiting` for a file that had been sent whole. That red was the test's own clock; the question whether it could happen with the real one was worth asking separately.

What was done: on the desktop a file whose request has come whole keeps its transfer from going idle until it is in place, and its sender asking meanwhile is told to ask again. On the iPhone such a file is received although its transfer waits. A file that cannot be stored while its transfer waits starts from zero, on both: the desktop still remembered the name it had let go, and could later replace or delete another file that had it by then.

Two traps in the first attempt, both found by an independent review:

- **A stream's `'end'` is not when the last byte came.** It fires once the reader has taken everything, so a disk that stands still while opening the file or writing its tail was not covered. `IncomingMessage.complete` says that the request has come whole, as far as it has been taken off the connection: with nothing being written, that is some 130 KB. A larger file, or one whose sender closes the connection (Transfer's does after 45 s), is given up at those two steps as one whose connection breaks, and both sides say so.
- **Destroying such a request without an error leaves `pipeline()` waiting for ever** (seen on Node 22.16 and 26.13): complete but not read to its end, it counts neither as ended nor as broken. The bytes held were then never given up, and every question about the file, its cancel included, went unanswered. The request is now destroyed with an error.

Not caught before, because the tests here move only the time *between* bytes. `resume.integration.test.ts` now lets the disk stand still at each step from opening the file to renaming it, with the reverse beside it: a sender that has sent every byte but keeps its request open still goes idle.

## Later still: the time before the first byte

A resend that goes on from bytes kept across a restart waits while the desktop reads those bytes again to hash them. The transfer is already under way then, and nothing refreshed its timer: on a slow disk a few GB take more than 30 seconds (computed from the reading speed, not measured on such a disk). The transfer went waiting, the bytes just read were dropped without being deleted, and the sender sent the whole file again under a second name, with the old `.part` file and the empty file of its name staying for good. Closing the app during the reading lost them the same way, since nothing recorded where they were until they had been read.

An independent review of another repair found it; nobody had reported it. The iPhone refreshed the timer there from the start; the desktop did not, and the rule both follow speaks of bytes received and sent, which these are not.

What was done: each chunk read refreshes the timer, where the bytes are is recorded before they are read, and bytes read for a transfer that went waiting meanwhile are its own, while those of a file cancelled meanwhile are read no further and deleted. What stays is the sender's limit: it waits six minutes for the answer (`T_SENDER_MS`), the time the receiver's user takes to accept included. Past that its message fails. A resend is then answered that the receiver is busy until all the bytes have been read and the transfer has gone waiting, and goes on from them after that; it starts from zero only when it comes while they are still being read and the transfer already waits, because the disk stood still. `resume.integration.test.ts` moves the receiver's clock between the chunks it reads, and lets the disk stand still there as well.

The iPhone, whose timer was right, still lost the bytes, without leaving files behind: closing the app during the reading did it there too, and so did leaving the network, where a transfer that resumes goes waiting. It now does all three things the desktop does. `LoopbackTests.swift` takes its receiver off the network between two parts it reads.
