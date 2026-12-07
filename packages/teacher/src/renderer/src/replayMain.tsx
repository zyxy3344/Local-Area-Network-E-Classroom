import React from 'react'
import { createRoot } from 'react-dom/client'
import ReplayView from './replay'

/** 录像回放窗口入口 */
const container = document.getElementById('root')
if (container) {
  createRoot(container).render(
    <React.StrictMode>
      <ReplayView />
    </React.StrictMode>,
  )
}