// AuthWapp website: navigation, code tabs, copy buttons, table of contents.
(() => {
  'use strict'

  const year = document.getElementById('year')
  if (year) year.textContent = String(new Date().getFullYear())

  // Navigation menu on small screens.
  const menuBtn = document.getElementById('menuBtn')
  const navLinks = document.getElementById('navLinks')
  if (menuBtn && navLinks) {
    const setOpen = open => {
      navLinks.classList.toggle('open', open)
      menuBtn.setAttribute('aria-expanded', String(open))
      menuBtn.setAttribute('aria-label', open ? 'Close navigation' : 'Open navigation')
    }
    menuBtn.addEventListener('click', () => setOpen(!navLinks.classList.contains('open')))
    navLinks.addEventListener('click', event => {
      if (event.target.closest('a')) setOpen(false)
    })
  }

  // Code samples behind tabs: one <pre data-panel> per tab, only one visible.
  for (const group of document.querySelectorAll('[data-tabs]')) {
    const tabs = [...group.querySelectorAll('[role="tab"]')]
    const panels = [...group.querySelectorAll('[data-panel]')]
    for (const tab of tabs) {
      tab.addEventListener('click', () => {
        for (const other of tabs) {
          const selected = other === tab
          other.classList.toggle('active', selected)
          other.setAttribute('aria-selected', String(selected))
        }
        for (const panel of panels) panel.hidden = panel.dataset.panel !== tab.dataset.tab
      })
    }
  }

  // A "Copy" button on every code block. It copies the sample currently shown.
  for (const block of document.querySelectorAll('.code-content, .codeblock:not([data-nocopy])')) {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'copy-btn'
    button.textContent = 'Copy'
    button.addEventListener('click', async () => {
      const sample = [...block.querySelectorAll('pre')].find(pre => !pre.hidden)
      if (!sample) return
      try {
        await navigator.clipboard.writeText(sample.textContent)
        button.textContent = 'Copied!'
      } catch {
        button.textContent = 'Select & copy'
      }
      setTimeout(() => { button.textContent = 'Copy' }, 1600)
    })
    block.append(button)
  }

  // Documentation: table of contents that follows the reader.
  const docNav = document.getElementById('docNav')
  const tocBtn = document.getElementById('tocBtn')
  if (docNav) {
    const links = new Map()
    for (const link of docNav.querySelectorAll('a[href^="#"]')) links.set(link.getAttribute('href').slice(1), link)
    const targets = [...links.keys()].map(id => document.getElementById(id)).filter(Boolean)

    let current = null
    let scheduled = false
    const update = () => {
      scheduled = false
      let reached = targets[0]
      for (const target of targets) {
        if (target.getBoundingClientRect().top <= 130) reached = target
      }
      if (!reached || reached.id === current) return
      current = reached.id
      for (const [id, link] of links) link.classList.toggle('active', id === current)
    }
    const schedule = () => {
      if (scheduled) return
      scheduled = true
      requestAnimationFrame(update)
    }
    addEventListener('scroll', schedule, { passive: true })
    addEventListener('resize', schedule)
    update()

    if (tocBtn) {
      const setOpen = open => {
        docNav.classList.toggle('open', open)
        tocBtn.setAttribute('aria-expanded', String(open))
      }
      tocBtn.addEventListener('click', () => setOpen(!docNav.classList.contains('open')))
      docNav.addEventListener('click', event => {
        if (event.target.closest('a')) setOpen(false)
      })
    }
  }
})()
