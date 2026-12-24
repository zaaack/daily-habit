type VConsoleLike = {
  show: () => void
  hide: () => void
  compInstance?: { show?: boolean }
}

let vc: VConsoleLike | null = null

async function getConsole(): Promise<VConsoleLike> {
  if (!vc) {
    const mod = await import('vconsole')
    const Ctor = (mod as any).default ?? mod
    vc = new Ctor({ theme: 'dark' }) as VConsoleLike
  }
  return vc
}

export async function toggleVConsole(): Promise<void> {
  const c = await getConsole()
  if (c.compInstance?.show) c.hide()
  else c.show()
}
