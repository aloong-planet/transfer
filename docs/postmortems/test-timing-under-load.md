# Tests that fail only under full-suite load

## Symptom

`pnpm test` was red about one run in two on a busy Mac, each time in a different mix of four files: the multicast integration tests (`waitFor timeout`), the app-core end-to-end tests and the file-hash memory test (vitest's 5000 ms test timeout), and the slow-upload idle test (`upload timeout`). Run alone, the same files always passed. Nothing in the code under test was wrong.

## Root causes (one per kind of budget)

| Test | Budget | What actually happened under load |
|---|---|---|
| multicast, app-core discovery | 3 s per wait / 5 s per test | The **first datagram on a freshly created multicast socket** arrives late: measured up to ~1.8 s from a standalone probe and ~3 s inside the tests, never lost. A long-lived socket on the same machine at the same time saw at most 67 ms. |
| file-hash memory test | vitest default 5 s | Hashing 384 MB twice is CPU-bound: 1–2 s alone, 3–16 s under one or two concurrent suites. The assertion is about memory, so the time limit had nothing to do with it. |
| upload-idle slow transfer | 500 ms idle threshold (production: 45 s) | The test's receiver throttled with one `setTimeout(chunk / rate)` per chunk. Each timer's lateness adds to the next, so the effective rate falls under load (the upload, ~1.3 s on an idle machine, took ~6 s) and the gap between progress touches grows toward the idle threshold. The process itself was never stalled: event-loop delay stayed under 200 ms. |

Also found: two negative checks slept a fixed 200 ms and then asserted that nothing had happened. When the first datagram takes longer than that, the assertion passes without the datagram ever having arrived.

## Dead ends

- **"Multicast is routed into the VPN tunnel."** The machine runs a proxy with a TUN interface that owns a `224.0.0/4` route. A probe sending every 500 ms recorded the routing interface and delivery for 8 minutes across the failing runs: always `en0`, 0 lost.
- **"The test worker is starved."** Measuring `monitorEventLoopDelay` during each wait showed 13–41 ms while the waits took 1.5–3.8 s. The process was running; the datagram was late.
- **Rejected without trying: raising the idle threshold of the upload test.** It would hide the drift rather than remove it; pacing against the clock keeps the 500 ms threshold and the test's meaning.

## What was done

- Wait helpers bound a hang (15 s), not a speed; the tests that wait carry a 30 s timeout, and the file-hash memory test 60 s (the convention in `transfer/`: per-test timeout as the third argument).
- Negative checks wait for a **witness**: a datagram that must be handled (sent after the one under test from the same socket, or the reply itself reaching `onDevice`) before asserting that something did not happen.
- Throttles in tests are **paced against the clock** (release each chunk when the bytes so far are due), never by summing per-chunk delays.

## Later: three more causes, seen on GitHub's Linux runners

| Test | What happened | What was done |
|---|---|---|
| app-core end-to-end (`ECONNREFUSED 127.0.0.1:56336` or `:56340`; `expected 57319 to be 57318`) | The fixed test ports lay in the range from which the system hands ports to outgoing connections (Linux from 32768, macOS and Windows from 49152). Where one of those held a test's port, AppCore fell back to the next port, as it should, and the test's requests to the port it had asked for were refused. | Fixed test ports lie below 32768. |
| upload-idle slow transfer (`upload timeout`, about 2 s in, when the whole body had been handed over) | The kernel's socket buffers grow by themselves, on Linux to several MB (inferred from when it failed, not measured). Everything in them is already sent as far as the sender can see; at 8 MB/s more than 4 MB of it takes the receiver longer than the 500 ms threshold. | Sender and receiver are joined in memory, with no kernel buffers between them. |
| resume, slow resumed upload (the file shown waiting a second time) | The receiver judged idleness by the wall clock with a 300 ms threshold. The gaps between bytes measure at most 50 ms, so only a stall of the machine explains it; the stall itself was not observed. | In the slow phase the receiver's clock moves only with the bytes let through. |

The thresholds are unchanged. With the sender's or the receiver's activity mark removed from the code, the test for it still fails.

## Later still: the resume tests

`src/main/transfer/resume.integration.test.ts` stayed red now and then, a different case each time. Four causes, all in the test (the first one led to a fault in the app that shows the same way, see [idle-timeout-kills-long-transfer.md](idle-timeout-kills-long-transfer.md)):

| Symptom | What happened | What was done |
|---|---|---|
| A file that should arrive ends as `failed` or `waiting` | The receiver judged idleness by the wall clock with a 300 ms threshold. One stall of 400 ms, put in on purpose, turns 11 or 12 of the 34 cases red, one of them with the message seen on GitHub. | The receiver's clock stands still unless a test moves it, and the thresholds are production's. |
| `small: 'waiting'` instead of `'done'` | The connection was cut once the *receiver* had the small file, while its answer was still on the way to the sender: 27 of 240 runs with six processes at a time. | The cut waits until the *sender* has the answer. |
| `expected stopped, got done`, or `waitUntil timeout` while waiting for the break | The small file was slow, and the large one had arrived whole before the cut. | The proxy lets no more than 1 MB of the large file through before the cut. |
| `write EPROTO … wrong version number` (macOS) | For a listener on `::` with port 0, macOS also hands out a port that another program holds on 127.0.0.1, and what is sent to 127.0.0.1 reaches that program: in one lap through the port range, each of 1,500 held ports was handed out. On `127.0.0.1` or `0.0.0.0`, none was. | The receiver listens on 127.0.0.1; the one case that needs a second address opens an entrance at `::1`. |

On GitHub's runners the whole suite then ran 294 times without a red test; the old version of the file was red once in 260. The stall behind the red run on master was not caught in the act: over 2,080 runs of that case the longest gap between bytes was 43 ms.

Two traps on the way:

- **The first port experiments found no collision.** macOS hands ports out in order, so a few thousand listeners never came round to the ports already held. The experiment has to go through the whole range.
- **A test that waits for time to pass cannot tell a stall from a silence.** Moving the clock from the test makes the difference, and took the file from 18.5 s to 7.4 s.

## How to measure it next time

- Repeat the full suite (`vitest run --reporter=json --outputFile=…`) ten times and compare per-test durations with the budgets; one green run says nothing.
- Widen the test timeout temporarily to see true durations instead of the cut-off.
- Inside a wait, record both the elapsed time and `perf_hooks.monitorEventLoopDelay().max`: a long wait with a small loop delay means the event is late, not the process.
- For multicast, compare a long-lived socket with freshly created ones on the same machine at the same time.
- Put the suspected fault in on purpose (stop the process with `Atomics.wait`, answer late, hold one file back) and compare the message with the one seen: that takes minutes where waiting for chance takes hundreds of runs.
- Two suites on one machine collide on the fixed test ports (multicast 25317; app-core 26000, 26317–26342 and 27317); exclude those files from the second suite when generating load.
