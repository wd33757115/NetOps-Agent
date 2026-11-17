import React from 'react'
import type { AppFrontend } from '@netops/apps/types'
const ScheduledTaskApp = React.lazy(() => import('./ScheduledTaskApp'))
export default { routes: [{ path: '', component: ScheduledTaskApp }] } satisfies AppFrontend
