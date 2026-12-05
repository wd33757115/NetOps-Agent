export const workbenchEnabled =
  import.meta.env.VITE_WORKBENCH_ENABLED !== 'false'
export const documentsEnabled = import.meta.env.VITE_OFFICIAL_DOCUMENTS_ENABLED !== 'false'
export const appRoutes = {
  workbench: '/workbench',
  devices: '/apps/device-management',
  documents: '/apps/official-documents',
  firewall: '/apps/firewall-policy',
  patrol: '/apps/inspection',
  rules: '/apps/rule-governance',
}

/** Accept existing links as well as canonical ones, preserving evidence parameters. */
export function businessHref(href: string): string {
  if (!href.startsWith('/')) return href
  const url = new URL(href, 'https://netops.invalid')
  if (url.pathname === '/apps/patrol' || (url.pathname === '/devices' && url.searchParams.get('tab') === 'patrol')) {
    url.pathname = appRoutes.patrol
    url.searchParams.delete('tab')
    return url.pathname + url.search + url.hash
  }
  if (['/devices', '/admin/netops/devices', '/apps/rule-governance/devices'].includes(url.pathname)) {
    url.pathname = appRoutes.devices
    return url.pathname + url.search + url.hash
  }
  if (
    url.pathname === '/skills/parser'
    || url.pathname.startsWith('/skills/parser/')
    || url.pathname === '/apps/patrol-rules'
    || url.pathname.startsWith('/apps/patrol-rules/')
  ) {
    url.pathname = url.pathname
      .replace('/skills/parser', appRoutes.rules)
      .replace('/apps/patrol-rules', appRoutes.rules)
    return url.pathname + url.search + url.hash
  }
  return url.pathname + url.search + url.hash
}
