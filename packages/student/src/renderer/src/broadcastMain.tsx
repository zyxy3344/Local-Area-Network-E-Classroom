import React from 'react'
import { createRoot } from 'react-dom/client'
import BroadcastView from './broadcast'
import './styles.css'

/** 广播全屏视图入口 */
const container = document.getElementById('root')
if (container) {
  createRoot(container).render(
    <React.StrictMode>
      <BroadcastView />
    </React.StrictMode>,
  )
}
