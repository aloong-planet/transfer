// The desktop app window's shared markup: the sidebar with the app update button, and the confirmation asked before
// an update is installed while files are being transferred. The look is app-window.css; the words are copy.js.
//
// A plain script that sets one global, not a module, so a page still opens by double-click over file://.
//   AppWindow.sidebar(el, options)      writes the sidebar into el, an element marked data-shared-block="sidebar"
//     lang        'zh' | 'en'
//     selected    the index of the selected device, or -1
//     badge       the unread count on the first device; none when 0 or absent
//     update      { phase: 'downloading' | 'ready' | 'installing', version, progress }; any other phase shows no button
//     onUpdate    called when the ready button is clicked
//     onPick      called with the index of the device clicked
//     settings    'link': the settings button opens the settings prototype; absent: it does nothing
//   AppWindow.confirmInstall(win, { lang, onAnswer })   puts the confirmation over the window until it is answered;
//                                       onAnswer gets "install" or "cancel". Without options, takes it away
//   AppWindow.icon(name, size)           one of the icons below, as markup
//   AppWindow.fill(text, values)         a copy string with its {name} places filled in
window.AppWindow = (() => {
  // Each icon's inner elements, as the app draws them; download and loader-circle are Lucide's
  const ICONS = {
    theme: '<path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.9 4.9 1.4 1.4"/><path d="m17.7 17.7 1.4 1.4"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.3 17.7-1.4 1.4"/><path d="m19.1 4.9-1.4 1.4"/><path d="M12 8a2.83 2.83 0 0 0 4 4 4 4 0 1 1-4-4"/>',
    settings: '<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/>',
    inbox: '<polyline points="22 12 16 12 14 15 10 15 8 12 2 12"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/>',
    camera: '<path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z"/><circle cx="12" cy="13" r="3"/>',
    paperclip: '<path d="M13.234 20.252 21 12.3"/><path d="m16 6-8.414 8.586a2 2 0 0 0 0 2.828 2 2 0 0 0 2.828 0l8.414-8.586a4 4 0 0 0 0-5.656 4 4 0 0 0-5.656 0l-8.415 8.585a6 6 0 1 0 8.486 8.486l7.766-7.952"/>',
    send: '<path d="M14.536 21.686a.5.5 0 0 0 .937-.024l6.5-19a.496.496 0 0 0-.635-.635l-19 6.5a.5.5 0 0 0-.024.937l7.93 3.18a2 2 0 0 1 1.112 1.11z"/><path d="m21.854 2.147-10.94 10.939"/>',
    'file-text': '<path d="M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z"/><path d="M14 2v5a1 1 0 0 0 1 1h5"/><path d="M10 9H8"/><path d="M16 13H8"/><path d="M16 17H8"/>',
    'file-video': '<path d="M4 12V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.706.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2"/><path d="M14 2v5a1 1 0 0 0 1 1h5"/><path d="m10 17.843 3.033-1.755a.64.64 0 0 1 .967.56v4.704a.65.65 0 0 1-.967.56L10 20.157"/><rect width="7" height="6" x="3" y="16" rx="1"/>',
    download: '<path d="M12 15V3"/><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5"/>',
    'loader-circle': '<path d="M21 12a9 9 0 1 1-6.219-8.56"/>'
  }
  const icon = (name, size) =>
    `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>`
  const fill = (text, values) => text.replace(/\{(\w+)\}/g, (all, name) => String(values[name] ?? all))

  function ring(percent) {
    const c = 2 * Math.PI * 7
    return `<svg class="upd-ring" width="14" height="14" viewBox="0 0 18 18" aria-hidden="true"><circle class="track" cx="9" cy="9" r="7"/><circle class="arc" cx="9" cy="9" r="7" stroke-dasharray="${c.toFixed(2)}" stroke-dashoffset="${(c * (1 - percent / 100)).toFixed(2)}" transform="rotate(-90 9 9)"/></svg>`
  }

  function updateButton(c, update) {
    if (update?.phase === 'ready') {
      const label = fill(c.updateReady, update)
      return `<button type="button" class="upd" data-update title="${label}" aria-label="${label}"><span class="upd-dot">${icon('download', 12)}</span></button>`
    }
    if (update?.phase === 'downloading') {
      const label = fill(c.updateDownloading, { percent: update.progress })
      return `<span class="upd" data-update title="${label}" aria-label="${label}"><span class="upd-dot">${ring(update.progress)}</span></span>`
    }
    if (update?.phase === 'installing') {
      return `<span class="upd" data-update title="${c.updateInstalling}" aria-label="${c.updateInstalling}"><span class="upd-dot"><span class="upd-spin">${icon('loader-circle', 13)}</span></span></span>`
    }
    return ''
  }

  function sidebar(el, o) {
    const c = window.PROTOTYPE_COPY[o.lang]
    const device = (i, name, sub, off) =>
      `<div class="sb-dev${i === o.selected ? ' on' : ''}${off ? ' off' : ''}" data-device="${i}"><div><div class="sb-name"><span class="sb-dot"></span>${name}</div><div class="sb-sub">${sub}</div></div>${i === 0 && o.badge ? `<span class="sb-badge">${o.badge}</span>` : ''}</div>`
    const goto = o.settings === 'link' ? ' data-goto="general/settings" data-goto-href="../general/prototype-settings.html"' : ''
    el.classList.add('sb')
    el.innerHTML =
      `<div class="sb-brand"><strong>Transfer</strong><div class="sb-tools">${updateButton(c, o.update)}` +
      `<button type="button" class="sb-btn" title="${c.themeTip}">${icon('theme', 16)}</button>` +
      `<button type="button" class="sb-btn" title="${c.settings}"${goto}>${icon('settings', 16)}</button></div></div>` +
      `<div class="sb-self">${c.selfName}<div class="sb-addr">192.168.3.12</div></div>` +
      `<div class="sb-entry">${icon('inbox', 16)}${c.receivedFiles}</div>` +
      `<div class="sb-group">${c.onlineGroup}</div>` +
      device(0, c.deviceLiving, 'macOS · 192.168.3.24') + device(1, c.deviceWork, c.deviceWorkSub) +
      `<div class="sb-group">${c.offlineGroup}</div>` +
      device(2, c.deviceOld, `Windows · ${c.offline}`, true)
    el.onclick = (e) => {
      if (e.target.closest('button.upd')) o.onUpdate?.()
      const row = e.target.closest('[data-device]')
      if (row) o.onPick?.(Number(row.dataset.device))
    }
  }

  function confirmInstall(win, o) {
    win.querySelector('[data-shared-block="update-confirm"]')?.remove()
    if (!o) return
    const c = window.PROTOTYPE_COPY[o.lang]
    const mask = document.createElement('div')
    mask.className = 'mask'
    mask.dataset.sharedBlock = 'update-confirm'
    mask.innerHTML = `<div class="dlg" role="alertdialog" aria-label="${c.confirmTitle}"><h3>${c.confirmTitle}</h3><p>${c.confirmBody}</p>` +
      `<div class="dlg-foot"><button type="button" class="dlg-btn" data-answer="cancel">${c.cancel}</button><button type="button" class="dlg-btn p" data-answer="install">${c.confirmInstall}</button></div></div>`
    mask.onclick = (e) => {
      const answer = e.target === mask ? 'cancel' : e.target.closest('[data-answer]')?.dataset.answer
      if (!answer) return
      mask.remove()
      o.onAnswer(answer)
    }
    win.append(mask)
  }

  return { sidebar, confirmInstall, icon, fill }
})()
