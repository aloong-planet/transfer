// 原型注册表:画廊壳(index.html)的数据源。生成原型追加一条,删除原型删对应条目。
// 条目 schema:{module, type:'ui'|'logic', id, name, path}——内容(问题/图/命令)都在各原型页内,此处只登记。
// The app every prototype belongs to; app-identity.js puts it on each browser tab (icon path is relative to this directory).
window.PROTOTYPE_APP = { name: 'Transfer', icon: '../../build/icon.png' }
window.PROTOTYPES = [
  {
    module: 'transfer-chat', type: 'ui', id: 'main-window',
    name: '主界面(双栏)',
    path: 'transfer-chat/prototype-main-window.html'
  },
  {
    module: 'transfer-chat', type: 'ui', id: 'file-type-icons',
    name: '文件类型图标',
    path: 'transfer-chat/prototype-file-type-icons.html'
  },
  {
    module: 'transfer-chat', type: 'ui', id: 'transfer-speed',
    name: '传输速度与总耗时',
    path: 'transfer-chat/prototype-transfer-speed.html'
  },
  {
    module: 'transfer-chat', type: 'ui', id: 'empty-state-icon',
    name: '聊天空状态图标',
    path: 'transfer-chat/prototype-empty-state-icon.html'
  },
  {
    module: 'transfer-chat', type: 'ui', id: 'jump-to-latest',
    name: '跳到最新按钮(染色玻璃深浅)',
    path: 'transfer-chat/prototype-jump-to-latest.html'
  },
  {
    module: 'transfer-chat', type: 'ui', id: 'image-menu',
    name: 'Image context menu (copy image)',
    path: 'transfer-chat/prototype-image-menu.html'
  },
  {
    module: 'transfer-chat', type: 'logic', id: 'message-state',
    name: '消息状态机',
    path: 'transfer-chat/message-state/index.html'
  },
  {
    module: 'general', type: 'ui', id: 'settings',
    name: '设置弹层(单列分区)',
    path: 'general/prototype-settings.html'
  },
  {
    module: 'screenshot', type: 'ui', id: 'annotation-toolbar',
    name: '标注工具条(图标)',
    path: 'screenshot/prototype-annotation-toolbar.html'
  },
  {
    module: 'landing-page', type: 'ui', id: 'footer-beian',
    name: '页脚备案号(国内镜像)',
    path: 'landing-page/prototype-footer-beian.html'
  },
  {
    module: 'ios-client', type: 'ui', id: 'chats',
    name: 'iPhone: chats',
    path: 'ios-client/prototype-chats.html'
  },
  {
    module: 'ios-client', type: 'ui', id: 'chat',
    name: 'iPhone: conversation',
    path: 'ios-client/prototype-chat.html'
  },
  {
    module: 'ios-client', type: 'candidates', id: 'chat-motion',
    name: 'iPhone: conversation, motion',
    path: 'ios-client/candidates-chat.html'
  },
  {
    module: 'ios-client', type: 'candidates', id: 'chats-icons',
    name: 'iPhone: chats, device icons',
    path: 'ios-client/candidates-chats.html'
  },
  {
    module: 'ios-client', type: 'ui', id: 'files',
    name: 'iPhone: files',
    path: 'ios-client/prototype-files.html'
  },
  {
    module: 'ios-client', type: 'ui', id: 'settings',
    name: 'iPhone: settings',
    path: 'ios-client/prototype-settings.html'
  }
]
