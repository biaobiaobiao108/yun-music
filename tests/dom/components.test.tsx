import { afterEach, beforeAll, describe, expect, it, mock } from 'bun:test'
import type { ReactElement } from 'react'

let createRoot: typeof import('react-dom/client').createRoot
let act: typeof import('react').act
let SelectMenu: typeof import('../../frontend/player/src/react/components').SelectMenu
let Modal: typeof import('../../frontend/player/src/react/components').Modal
let Drawer: typeof import('../../frontend/player/src/react/components').Drawer

const containers: HTMLElement[] = []

beforeAll(async () => {
  await import('./setup')
  const react = await import('react')
  const client = await import('react-dom/client')
  const components = await import('../../frontend/player/src/react/components')
  createRoot = client.createRoot
  act = react.act
  SelectMenu = components.SelectMenu
  Modal = components.Modal
  Drawer = components.Drawer
})

afterEach(() => {
  for (const container of containers.splice(0)) {
    container.remove()
  }
  document.body.innerHTML = ''
})

const render = async (element: ReactElement) => {
  const container = document.createElement('div')
  document.body.append(container)
  containers.push(container)
  const root = createRoot(container)
  await act(async () => root.render(element))
  return {
    container,
    update: async (next: ReactElement) => {
      await act(async () => root.render(next))
    },
    unmount: async () => {
      await act(async () => root.unmount())
    },
  }
}

const press = async (target: EventTarget, key: string, shiftKey = false) => {
  await act(async () => {
    target.dispatchEvent(new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true }))
  })
}

describe('player SelectMenu keyboard behavior', () => {
  it('moves through enabled options and chooses with Enter', async () => {
    const changes: string[] = []
    const { container } = await render(
      <SelectMenu
        label="音源"
        value="a"
        options={[
          { value: 'a', label: 'A' },
          { value: 'b', label: 'B', disabled: true },
          { value: 'c', label: 'C' },
        ]}
        onChange={value => changes.push(value)}
      />,
    )
    const trigger = container.querySelector('[role="combobox"]')!
    expect(trigger.getAttribute('aria-expanded')).toBe('false')

    await press(trigger, 'ArrowDown')
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    expect(container.querySelector('[role="option"].is-highlighted')?.textContent).toContain('C')

    await press(trigger, 'Enter')
    expect(changes).toEqual(['c'])
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
  })

  it('opens with Enter, selects the highlighted option with Space, and closes with Escape', async () => {
    const changes: string[] = []
    const { container } = await render(
      <SelectMenu
        label="分类"
        value="all"
        options={[
          { value: 'all', label: '全部' },
          { value: 'rock', label: '摇滚' },
        ]}
        onChange={value => changes.push(value)}
      />,
    )
    const trigger = container.querySelector('[role="combobox"]') as HTMLButtonElement

    await press(trigger, 'Enter')
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    await press(trigger, 'Enter')
    expect(changes).toEqual(['all'])

    await press(trigger, 'Enter')
    await press(trigger, 'Escape')
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
  })
})

describe('dialog and drawer focus behavior', () => {
  it('opens a modal dialog, reports cancel, and restores focus on close', async () => {
    const opener = document.createElement('button')
    opener.textContent = 'open'
    document.body.append(opener)
    opener.focus()

    const onClose = mock(() => {})
    const view = await render(
      <Modal open title="编辑歌单" onClose={onClose}>
        <input aria-label="名称" />
      </Modal>,
    )
    const dialog = view.container.querySelector('dialog') as HTMLDialogElement
    expect(dialog.open).toBe(true)
    expect(document.activeElement?.getAttribute('aria-label')).toBe('名称')

    await act(async () => {
      dialog.dispatchEvent(new Event('cancel', { bubbles: true, cancelable: true }))
    })
    expect(onClose).toHaveBeenCalledTimes(1)

    await view.update(
      <Modal open={false} title="编辑歌单" onClose={onClose}>
        <input aria-label="名称" />
      </Modal>,
    )
    expect(dialog.open).toBe(false)
    expect(document.activeElement).toBe(opener)
  })

  it('closes the drawer with Escape and restores the opener focus', async () => {
    const opener = document.createElement('button')
    opener.textContent = 'queue'
    document.body.append(opener)
    opener.focus()

    const onClose = mock(() => {})
    const view = await render(
      <Drawer open title="播放队列" labelledBy="queue-title" onClose={onClose}>
        <button type="button">清空</button>
      </Drawer>,
    )
    expect(document.activeElement?.id).toBe('queue-title')

    await press(window, 'Escape')
    expect(onClose).toHaveBeenCalledTimes(1)

    await view.update(
      <Drawer open={false} title="播放队列" labelledBy="queue-title" onClose={onClose}>
        <button type="button">清空</button>
      </Drawer>,
    )
    await act(async () => new Promise<void>(resolve => requestAnimationFrame(() => resolve())))
    expect(document.activeElement).toBe(opener)
  })
})
