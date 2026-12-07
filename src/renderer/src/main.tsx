/**
 * @file main.tsx
 * @description 渲染进程主入口：把 App 挂载到 #root 并加载全局样式。
 * @dependencies react, react-dom/client, ./App, ./styles.css
 * @usedBy src/renderer/index.html（<script type="module" src="/src/main.tsx">）
 * @note 使用 React.StrictMode 包裹；挂载节点为 index.html 中的 #root。
 */
import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import './styles.css'

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
)
