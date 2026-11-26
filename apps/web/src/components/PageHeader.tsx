import type { ReactNode } from 'react';
import type { SourceMeta } from '@am/contracts';
import { timeLabel } from '../lib/format';

interface PageHeaderProps {
  serial: string;
  kicker: string;
  title: string;
  deck: ReactNode;
  asOf?: string;
  source?: SourceMeta;
  note?: string;
  /** 覆盖右上角时间文案；静态内容可传固定说明，不传则按 asOf 格式化 */
  timeText?: string;
}

const MODE_LABEL: Record<SourceMeta['mode'], string> = {
  demo: '演示数据',
  live: '实时行情',
  mixed: '混合数据源',
};

export function PageHeader({ serial, kicker, title, deck, asOf, source, note, timeText }: PageHeaderProps) {
  const hint = note ?? source?.note;
  return (
    <header className="page-head">
      <div className="page-head-main">
        <div className="kicker">
          <span>{serial}</span>
          <span className="slash">/</span>
          <span>{kicker}</span>
        </div>
        <h1 className="page-title">{title}</h1>
        <p className="page-deck">{deck}</p>
      </div>
      <span className="page-ghost" aria-hidden="true">
        {serial}
      </span>
      <div className="head-meta">
        {source && (
          <span className={source.mode === 'live' ? 'data-badge live' : 'data-badge'} title={`渠道：${source.provider}`}>
            <span className="dot" />
            {source.label ?? (source.mode === 'demo' ? '演示数据' : `${MODE_LABEL[source.mode]} · ${source.provider}`)}
          </span>
        )}
        <span className="head-time">{timeText ?? (asOf ? timeLabel(asOf) : '正在接入数据…')}</span>
        {hint && (
          <span className="head-note" title={source?.note}>
            {hint}
          </span>
        )}
      </div>
    </header>
  );
}
