# iPhone files

## Question

Target feature: find any file the iPhone has received, whichever device sent it.

1. All files, newest first, under the day they arrived; each with its size, sender and time. A file whose device was removed has no sender.
2. 全部 / 图片与视频 / 文件 / 其他 (All / Photos & Videos / Documents / Other) narrow the list. 文件 / Documents holds documents, spreadsheets, presentations and archives; 其他 / Other holds audio and whatever is left. Photos and videos show as a grid, where the picture is what is recognised; the others show rows.
3. Search looks at file names and device names, within the chosen kind.
4. A tap opens the preview, and a long press offers the same actions as in a conversation.
5. Opened from a conversation, the same page lists that device's files only.

## Structure basis

The user chose a tab for the files, by date, with a kind of its own for documents, and a search, and received files only. The preview and the menu are iOS's own and are only suggested here.

## Demo scaffolding

Not part of the design, do not implement:

- Files: some received / none yet / opened from a conversation. The gallery opens the page as the tab; opened alone from the conversation page it starts with that device's files.
