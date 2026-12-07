import React from 'react'
import { createRoot } from 'react-dom/client'
import UnlockView from './unlock'
import './styles.css'

/** 应急解锁窗口入口 */
const container = document.getElementById('root')
if (container) {
  createRoot(container).render(
    <React.StrictMode>
      <UnlockView />
    </React.StrictMode>,
  )
}