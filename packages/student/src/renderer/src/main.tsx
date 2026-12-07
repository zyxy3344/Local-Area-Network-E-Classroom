import React from 'react'
import { createRoot } from 'react-dom/client'
import Panel from './panel'
import './styles.css'

/** 状态面板入口 */
const container = document.getElementById('root')
if (container) {
  createRoot(container).render(
    <React.StrictMode>
      <Panel />
    </React.StrictMode>,
  )
}
