/**
 * @file Sidebar.tsx
 * @description 左侧导航栏：发现 / 我的歌单 / B 站音乐 / 个人分组导航，以及用户登录态入口。
 * @dependencies react, lucide-react, ../store（useAppStore）, ./CoverImage
 * @usedBy App.tsx（常驻左侧渲染，并注入 onLogin / onLogout 回调）
 * @note 导航项通过 setActiveView 切换视图；用户区点击在登录与退出登录之间切换。
 */
import {
  Search, Library, Settings, ListMusic,
  Heart, Compass, Radio, BarChart3,
} from 'lucide-react'
import { useAppStore } from '../store'
import { CoverImage } from './CoverImage'

interface NavItem {
  id: string
  label: string
  icon: React.ReactNode
}

const discoverNav: NavItem[] = [
  { id: 'search', label: '发现音乐', icon: <Search size={18} /> },
  { id: 'library', label: '我的歌单', icon: <Library size={18} /> },
]

const collectionNav: NavItem[] = [
  { id: 'favorites', label: '我的收藏', icon: <Heart size={18} /> },
  { id: 'collections', label: '订阅合集', icon: <ListMusic size={18} /> },
  { id: 'watchlater', label: '稍后再看', icon: <Radio size={18} /> },
  { id: 'following', label: '关注的UP主', icon: <Compass size={18} /> },
]

const personalNav: NavItem[] = [
  { id: 'profile', label: '听歌记录', icon: <BarChart3 size={18} /> },
  { id: 'settings', label: '设置', icon: <Settings size={18} /> },
]

/** 哔哩哔哩小电视（填充款 · 经典蓝） */
function BiliTvIcon({ size = 18 }: { size?: number }) {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" role="img" viewBox="0 0 24 24"
      width={size} height={size} color="#00A1D6" fill="#00A1D6">
      <title>哔哩哔哩小电视 · 填充款 · 经典蓝</title>
      {/* 天线 */}
      <path d="M7.288 7.384 4.788 4.184a1 1 0 0 0-1.576 1.232l2.5 3.2a1 1 0 0 0 1.576-1.232Z" />
      <path d="M18.288 8.616 20.788 5.416a1 1 0 0 0-1.576-1.232l-2.5 3.2a1 1 0 0 0 1.576 1.232Z" />
      {/* 支脚 */}
      <path d="M8.894 20.947 7.894 22.947a1 1 0 0 1-1.788-.894l1-2a1 1 0 0 1 1.788.894Z" />
      <path d="M15.106 20.947 16.106 22.947a1 1 0 0 0 1.788-.894l-1-2a1 1 0 0 0-1.788.894Z" />
      {/* 机身 + 眼睛（evenodd 挖空） */}
      <path fillRule="evenodd" d="M6.5 6.5h11a5 5 0 0 1 5 5v5a5 5 0 0 1-5 5h-11a5 5 0 0 1-5-5v-5a5 5 0 0 1 5-5ZM8 12a1 1 0 0 1 2 0v3a1 1 0 0 1-2 0Zm6 0a1 1 0 0 1 2 0v3a1 1 0 0 1-2 0Z" />
    </svg>
  )
}

export function Sidebar({ onLogin, onLogout }: { onLogin: () => void; onLogout: () => void }) {
  const { activeView, setActiveView, user, playlists } = useAppStore()

  const renderNav = (items: NavItem[]) =>
    items.map((item) => (
      <button
        key={item.id}
        className={`nav-item ${activeView === item.id ? 'active' : ''}`}
        onClick={() => setActiveView(item.id)}
      >
        {item.icon}
        <span>{item.label}</span>
        {item.id === 'library' && playlists.length > 0 && (
          <span className="badge">{playlists.length}</span>
        )}
      </button>
    ))

  return (
    <aside className="sidebar">
      <div className="brand">
        <span className="logo"><BiliTvIcon size={19} /></span>
        <span>BBSound</span>
      </div>

      <div className="nav-section">
        <div className="nav-label">发现</div>
        {renderNav(discoverNav)}
      </div>

      <div className="nav-section">
        <div className="nav-label">B 站音乐</div>
        {renderNav(collectionNav)}
      </div>

      <div className="nav-section">
        <div className="nav-label">个人</div>
        {renderNav(personalNav)}
      </div>

        <div
            className="sidebar-user"
            onClick={user?.isLogin ? onLogout : onLogin}
            title={user?.isLogin ? '点击退出登录' : '点击登录'}
        >
            {user?.isLogin ? (
                <>
                    <CoverImage src={user.face} alt="" />
                    <div className="info">
                        <div className="name">{user.name}</div>
                        <div className="status">Lv.{user.level ?? 0} · 点击退出登录</div>
                    </div>
                </>
            ) : (
                <>
                    <span className="logo" style={{ width: 34, height: 34, fontSize: 14 }}>登</span>
                    <div className="info">
                        <div className="name">未登录</div>
                        <div className="status">点击扫码 / Cookie 登录</div>
                    </div>
                </>
            )}
        </div>

    </aside>
  )
}
