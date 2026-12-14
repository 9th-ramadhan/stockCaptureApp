import { useState } from 'react';
import { Activity, ArrowLeftRight, BarChart3, History } from 'lucide-react';
import { useOrderbookStream } from './hooks/useOrderbookStream.js';
import LiveOrderbookTab from './components/LiveOrderbookTab.jsx';
import BrokerSummaryTab from './components/BrokerSummaryTab.jsx';
import OrderbookHistoryTab from './components/OrderbookHistoryTab.jsx';
import TradingTab from './components/TradingTab.jsx';
import './App.css';

const TABS = [
  { id: 'live', label: 'Live Orderbook', icon: Activity },
  { id: 'broksum', label: 'Broker Summary', icon: BarChart3 },
  { id: 'history', label: 'Riwayat & Ringkasan Orderbook', icon: History },
  { id: 'trade', label: 'Trading Stockbit', icon: ArrowLeftRight },
];

export default function App() {
  const [activeTab, setActiveTab] = useState('live');
  const stream = useOrderbookStream();

  return (
    <div className="app-shell">
      <header className="app-header">
        <div className="header-inner">
          <div className="brand">
            <span className="brand-title">StockCapture</span>
            <span className="brand-subtitle">BEI Orderbook &amp; Broker Summary Monitor</span>
          </div>

          <nav className="tab-nav" aria-label="Navigasi utama">
            {TABS.map((tab) => {
              const Icon = tab.icon;
              const isActive = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  className={`tab-btn ${isActive ? 'active' : ''}`}
                  onClick={() => setActiveTab(tab.id)}
                >
                  <Icon size={15} />
                  <span>{tab.label}</span>
                  {tab.id === 'live' && stream.streamStatus.isRunning && (
                    <span className="live-dot" title="Stream Aktif" />
                  )}
                </button>
              );
            })}
          </nav>
        </div>
      </header>

      <main className="app-main">
        {activeTab === 'live' && (
          <LiveOrderbookTab
            connectionState={stream.connectionState}
            orderbooks={stream.orderbooks}
            streamStatus={stream.streamStatus}
            lastTickAt={stream.lastTickAt}
            flashMap={stream.flashMap}
            refreshStatus={stream.refreshStatus}
          />
        )}
        {activeTab === 'broksum' && <BrokerSummaryTab />}
        {activeTab === 'history' && <OrderbookHistoryTab />}
        {activeTab === 'trade' && <TradingTab />}
      </main>
    </div>
  );
}
