import { createRouter, createWebHistory } from 'vue-router'

import Overview from '@/views/Overview.vue'
import RevisitView from '@/views/RevisitView.vue'
import WorkbenchView from '@/views/WorkbenchView.vue'

const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: '/', name: 'overview', component: Overview },
    // 复访待办是独立业务页，必须排在动态的 /:moduleKey 之前。
    { path: '/revisit', name: 'revisit', component: RevisitView },
    { path: '/:moduleKey', name: 'module', component: WorkbenchView, props: true },
  ],
})

export default router
