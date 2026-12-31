# A fulfilled checksum over a file that lacks its beginning

> Area: resuming an interrupted transfer · the receiver's `.part` file

## Symptom

A file of 8,388,608 bytes stopped midway and waited. Its `.part` file was deleted in the receive folder meanwhile. When the connection came back the transfer went on, and both sides showed the file as delivered. On the disk it had 7,454,720 bytes: everything up to where it had stopped was missing.

## Root cause

The receiver hashes each chunk as it writes it and keeps that hash, and the count of bytes, in memory while the transfer waits. Asked how many bytes it held, it answered from that count. The sender went on from there, the `.part` file was opened for appending, which creates it when it is not there, and the hash went on from the bytes that had once been written.

So the SHA-256 at the end was that of the whole file, and was right. **A hash made while the bytes pass by proves what passed by, not what is on the disk.** For a file received in one go the two are the same; a file that waits up to a day in a folder everyone can write to is another matter: the user tidies up, a cleaner or a virus scanner removes it.

It is the second time. On the iPhone a fault in the app's own bookkeeping had the same outcome, zeros in front and the checksum fulfilled ([idle-timeout-kills-long-transfer.md](idle-timeout-kills-long-transfer.md)).

## Why nothing caught it

- The tests of a resume broke the connection, the receive folder's setting and the clock, but never touched the `.part` file.
- One of the two ways to go on was guarded: a resend looked whether the file was there. The other, the sender coming back by itself, did not. Bytes kept across a restart were safe for another reason, since they are read and hashed again.

## What was done

- The count of bytes held is given only while the `.part` file is there with that length, else it is 0. Every way to go on asks the same function (`heldBytes`).
- With nothing held, the file starts under a name reserved anew. Whoever deleted the `.part` file may have deleted the empty file beside it too, and its name may be another file's by now.
- Before a file gets its final name, its length is compared with the number of bytes hashed. That covers what happens after the question was answered.

## What was not done

- **Reading the kept bytes again before going on**, as after a restart. It would also find bytes changed in place with the length unchanged, but costs a reading of everything held at each reconnection, during which the sender waits for its answer. What deletes or cuts files is common; what rewrites them at the same length was not seen.
- **Comparing the time of the last change.** File systems and network shares round it or set it late, and each false alarm would send a large file again from its first byte.
