import { useEffect, useRef, useState } from 'react';
import { Button, Slider, Tabs, ToggleButton, ToggleButtonGroup } from '@heroui/react';
import { sampleSpring, springCSS } from '../utils/motionCurve';
import './motion-tuner.css';

const smooth = 'cubic-bezier(.22, 1, .36, 1)';
type Range = readonly [name: string, token: string, initial: number, min: number, max: number, step: number, unit: string];
const duration = (token: string, initial: number): Range => ['Duration', token, initial, 60, 800, 5, 'ms'];
const offset = (token: string, initial: number): Range => ['Offset', token, initial, 0, 24, 1, 'px'];
const bounce = (token: string): Range => ['Bounce', token, 1.45, 1, 2.2, .01, ''];
type Preset = { label: string; target: string; rows: Range[]; times: string[]; curve?: string };
const presets: Preset[] = [
  { label: 'Menu', target: '.cm-menu[data-cm-menu="root"], .dropdown__popover, .select__popover, .popover, .t-dropdown.is-open', rows: [['Squash', '--motion-menu-scale-y', .86, .5, 1, .01, ''], offset('--motion-menu-offset', 6), bounce('--motion-menu-y1')], times: ['--motion-menu-in', '--motion-menu-fade', '--motion-menu-out'], curve: '--motion-menu-ease' },
  { label: 'Submenu', target: '.cm-menu:not([data-cm-menu="root"])', rows: [['Squash', '--motion-submenu-scale-x', .88, .5, 1, .01, ''], offset('--motion-submenu-offset', 8), bounce('--motion-submenu-y1')], times: ['--motion-submenu-in', '--motion-submenu-fade', '--motion-submenu-out'], curve: '--motion-submenu-ease' },
  { label: 'Panel', target: '.modal__container:not(.image-preview-container, .composer-dialog__container)', rows: [['Start scale', '--motion-dialog-scale', .94, .6, 1, .01, ''], ['Damping ratio', 'panel-damping', .68, .35, 1, .01, '']], times: ['--motion-dialog-in', '--motion-dialog-fade', '--motion-dialog-out'], curve: '--motion-dialog-ease' },
  { label: 'Preview', target: '.image-preview.image-preview', rows: [['Start scale', '--motion-preview-scale', .78, .5, 1, .01, ''], ['Damping', 'preview-damping', 26, 16, 50, 1, '']], times: ['--motion-preview-in', '--motion-preview-fade', '--motion-preview-out', '--motion-preview-chrome-in', '--motion-preview-chrome-delay'], curve: '--motion-preview-spring' },
  { label: 'Toolbar', target: '.ask-float', rows: [['Lag', '--motion-toolbar-lag', 30, 0, 120, 1, 'ms'], ['Slide', '--motion-toolbar-slide', 10, 0, 40, 1, 'px']], times: ['--motion-toolbar-in', '--motion-toolbar-fade', '--motion-toolbar-out', '--motion-toolbar-width', '--motion-toolbar-content', '--motion-toolbar-buttons', '--motion-toolbar-lag'] },
  { label: 'Tooltip', target: '.tooltip, .t-tt[data-show="true"]', rows: [duration('--motion-tooltip-in', 140), offset('--motion-tooltip-offset', 4)], times: ['--motion-tooltip-in', '--motion-tooltip-fade', '--motion-tooltip-out'] },
  { label: 'Accordion', target: '.reasoning-chain__content[data-expanded="true"] .reasoning-chain__panel, .t-acc-panel[data-open="true"] .t-acc-panel-inner', rows: [duration('--acc-expand', 280), offset('--acc-offset', 6), ['Lag', '--acc-lag', 40, 0, 60, 1, 'ms']], times: ['--acc-expand', '--acc-collapse', '--acc-lag'] },
  { label: 'List', target: '.resource-tile, .sub-item, .tool-trace__item, .t-msg-enter', rows: [duration('--motion-list-in', 250), offset('--motion-list-offset', 8), ['Stagger', '--motion-list-stagger', 30, 0, 80, 1, 'ms']], times: ['--motion-list-in', '--motion-list-stagger', '--reveal-dur'] },
  { label: 'Toast', target: '.toast', rows: [duration('--motion-toast-in', 360), offset('--motion-toast-offset', 12)], times: ['--motion-toast-in', '--motion-toast-out'], curve: '--motion-toast-ease' },
  { label: 'Page', target: '.drawer__dialog, .panel-tabs .tabs__panel:not([hidden]), .settings-desktop-page, .app-navigation-workspace', rows: [duration('--motion-page-in', 240), offset('--motion-page-offset', 8)], times: ['--motion-page-in', '--motion-page-fade', '--motion-page-out', '--motion-panel-in', '--motion-panel-out', '--motion-layout'] },
];

function curveSamples(easing: string): number[][] {
  const values = easing.slice(easing.indexOf('(') + 1, -1).split(',').map(Number);
  if (easing.startsWith('linear(') && values.every(Number.isFinite)) return values.map((y, i) => [i / (values.length - 1), y]);
  const [ax, ay, bx, by] = easing.startsWith('cubic-bezier') && values.every(Number.isFinite) ? values : [.22, 1, .36, 1];
  const bezier = (t: number, a: number, b: number) => 3 * (1 - t) ** 2 * t * a + 3 * (1 - t) * t ** 2 * b + t ** 3;
  return Array.from({ length: 101 }, (_, i) => [bezier(i / 100, ax, bx), bezier(i / 100, ay, by)]);
}

type Tuning = Record<string, number>;
const tokenToMs = (value: string) => parseFloat(value) * (value.endsWith('s') && !value.endsWith('ms') ? 1000 : 1);
const displayed = (row: Range, values: Tuning) => values[row[1]] ?? row[2];

function overrides(preset: Preset, values: Tuning, defaults: Record<string, string>) {
  const tokens: Record<string, string> = {};
  const speed = values.speed ?? 1;
  for (const row of preset.rows) {
    const [, key, , , , , unit] = row;
    if (key.startsWith('--') && key in values) tokens[key] = `${values[key]}${unit}`;
  }
  for (const key of preset.times) {
    const base = tokenToMs(tokens[key] ?? defaults[key]);
    if (Number.isFinite(base) && speed !== 1) tokens[key] = `${Math.round(base / speed)}ms`;
  }
  if ('panel-damping' in values) {
    // Match the default peak at about 55% of the 180 ms response.
    const stiffness = (Math.PI / (.18 * .55 * Math.sqrt(1 - .68 ** 2))) ** 2;
    tokens['--motion-dialog-ease'] = springCSS(sampleSpring(stiffness, values['panel-damping'] * 2 * Math.sqrt(stiffness), 180));
  }
  if ('preview-damping' in values) tokens['--motion-preview-spring'] = springCSS(sampleSpring(600, values['preview-damping'], 540, 30));
  if (preset.label === 'Page' && ('--motion-page-in' in values || speed !== 1)) tokens['--motion-panel-in'] = tokens['--motion-page-in'];
  return tokens;
}

/** Replays the current visual state, without invoking product triggers or actions. */
function replay(preset: Preset, rate: number, active: Animation[]) {
  active.forEach(animation => animation.cancel());
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return [];
  const targets = [...document.querySelectorAll<HTMLElement>(preset.target)].filter(el =>
    !el.closest('[data-motion-tuner], [data-exiting], [data-leaving], [hidden], [inert]') && el.getClientRects().length);
  if (!targets.length) return [];
  const tokens = getComputedStyle(document.documentElement);
  const read = (key: string) => tokens.getPropertyValue(key).trim();
  const easing = read(preset.curve ?? '--ease-smooth-out') || smooth;
  const time = tokenToMs(read(preset.times[0])) || 240;
  const list = preset.label === 'List';
  const item = targets[targets.length - 1];
  const animations: Animation[] = [];
  for (const [index, el] of (list ? targets.slice(0, 30) : [item]).entries()) {
    const connected = getComputedStyle(el);
    const value = (name: string) => connected.getPropertyValue(name).trim();
    let start: Keyframe = { translate: `0 ${read('--motion-list-offset')}` };
    switch (preset.label) {
      case 'Menu': case 'Submenu': {
        const submenu = preset.label === 'Submenu';
        const prefix = submenu ? '--motion-submenu' : '--motion-menu';
        const horizontal = /^(left|right)$/.test(el.dataset.placement ?? '');
        const dy = el.dataset.placement === 'top' || el.matches('.t-dropdown') ? 1 : -1;
        const dx = el.classList.contains('cm-menu--flipped-x') || el.dataset.placement === 'left' ? 1 : -1;
        start = { translate: submenu || horizontal ? `${dx * parseFloat(read(`${prefix}-offset`))}px 0` : `0 ${dy * parseFloat(read(`${prefix}-offset`))}px`,
          scale: horizontal ? `${read(`${prefix}-scale-y`)} ${read(`${prefix}-scale-x`)}` : `${read(`${prefix}-scale-x`)} ${read(`${prefix}-scale-y`)}` };
        break;
      }
      case 'Panel': start = { scale: read('--motion-dialog-scale'), translate: `0 ${read('--motion-dialog-offset')}` }; break;
      case 'Preview': start = { scale: read('--motion-preview-scale') }; break;
      case 'Toolbar': start = { scale: '.96', translate: `0 ${value('--toolbar-offset') || '3px'}` }; break;
      case 'Tooltip': start = { scale: '.97', translate: `${value('--surface-x') || '0px'} ${value('--surface-y') || read('--motion-tooltip-offset')}` }; break;
      case 'Accordion': start = { translate: `0 -${read('--acc-offset')}` }; break;
      case 'Toast': start = { scale: '.96', translate: `0 ${read('--motion-toast-offset')}` }; break;
      case 'Page': {
        const edge = el.dataset.placement;
        start = { translate: edge === 'left' ? '-100% 0' : edge === 'right' ? '100% 0' : edge === 'top' ? '0 -100%' : edge === 'bottom' ? '0 100%' : `${read('--motion-page-offset')} 0` };
        break;
      }
    }
    const delay = list ? Math.min(index, 7) * tokenToMs(read('--motion-list-stagger')) : 0;
    const end = { scale: 'none', translate: 'none' };
    const run = (node: HTMLElement, frames: Keyframe[], options: KeyframeAnimationOptions) => {
      const animation = node.animate(frames, { fill: 'backwards', ...options });
      animation.playbackRate = rate;
      animations.push(animation);
    };
    run(el, [start, end], { duration: time, easing, delay, composite: 'add' });
    const fadeToken = preset.times.find(key => key.endsWith('-fade'));
    run(el, [{ opacity: 0 }, { opacity: 1 }], { duration: fadeToken ? tokenToMs(read(fadeToken)) : time * .6, easing: 'ease-out', delay });
    if (preset.label === 'Toolbar') {
      for (const child of el.querySelectorAll<HTMLElement>('.ask-float__preview, .ask-float__actions')) {
        const actions = child.classList.contains('ask-float__actions');
        run(child, [{ translate: `-${read('--motion-toolbar-slide')} 0`, opacity: .72 }, { translate: 'none', opacity: 1 }], {
          duration: tokenToMs(read(actions ? '--motion-toolbar-buttons' : '--motion-toolbar-content')),
          delay: tokenToMs(read('--motion-toolbar-lag')) * (actions ? 1 : 2 / 3), easing: smooth,
        });
      }
    }
    if (preset.label === 'Preview') {
      for (const button of el.querySelectorAll<HTMLElement>('.image-preview__header button, .image-preview__footer button')) {
        run(button, [{ scale: '.7', opacity: 0 }, { scale: '1', opacity: 1 }], {
          duration: tokenToMs(read('--motion-preview-chrome-in')), delay: tokenToMs(read('--motion-preview-chrome-delay')),
          easing: read('--motion-preview-chrome-ease') || smooth,
        });
      }
    }
  }
  return animations;
}

export function MotionTuner() {
  // 开发工具默认隐藏：它吸在右上角，会挡住弹层顶部的按钮和下载链接。
  const [shown, setShown] = useState(() => typeof localStorage !== 'undefined' && localStorage.getItem('wangke-motion-tuner') === '1');
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState(0);
  const [rate, setRate] = useState(1);
  const [settings, setSettings] = useState<Record<number, Tuning>>({});
  const [status, setStatus] = useState('');
  const frame = useRef(0);
  const running = useRef<Animation[]>([]);
  const [defaults] = useState(() => {
    const css = getComputedStyle(document.documentElement);
    return Object.fromEntries(presets.flatMap(preset => [...preset.times, ...(preset.curve ? [preset.curve] : [])]).map(key => [key, css.getPropertyValue(key).trim()]));
  });
  const preset = presets[tab];
  const values = settings[tab] ?? {};
  const root = document.documentElement;
  const css = overrides(preset, values, defaults);
  const ms = tokenToMs(css[preset.times[0]] ?? defaults[preset.times[0]]);
  const samples = curveSamples(preset.label === 'Menu' || preset.label === 'Submenu'
    ? `cubic-bezier(.2, ${displayed(preset.rows[2], values)}, .35, 1)`
    : css[preset.curve ?? ''] ?? defaults[preset.curve ?? ''] ?? smooth);
  const peak = samples.reduce((highest, point) => point[1] > highest[1] ? point : highest);
  useEffect(() => {
    if (!open) return;
    const tokens = Object.assign({}, ...presets.map((item, index) => overrides(item, settings[index] ?? {}, defaults)));
    const previous = Object.keys(tokens).map(key => [key, root.style.getPropertyValue(key)] as const);
    for (const [key, value] of Object.entries(tokens)) root.style.setProperty(key, String(value));
    return () => { for (const [key, value] of previous) value ? root.style.setProperty(key, value) : root.style.removeProperty(key); };
  }, [settings, root, defaults, open]);
  useEffect(() => () => {
    cancelAnimationFrame(frame.current);
    running.current.forEach(animation => animation.cancel());
  }, [open]);
  const play = (quiet = false) => {
    cancelAnimationFrame(frame.current);
    frame.current = requestAnimationFrame(() => {
      running.current = replay(preset, rate, running.current);
      if (!quiet) setStatus(running.current.length ? '' : 'Open an element of this kind, then replay.');
    });
  };
  const change = (key: string, value: number) => {
    setSettings(previous => ({ ...previous, [tab]: { ...previous[tab], [key]: value } }));
    play(true);
  };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(`:root {\n${Object.entries(css).map(([key, value]) => `  ${key}: ${value};`).join('\n')}\n}`);
      setStatus('CSS copied.');
    } catch { setStatus('Clipboard unavailable.'); }
  };

  const row = (range: Range) => {
    const [name, key, initial, min, max, step, unit] = range;
    const current = displayed(range, values);
    return <div className="motion-tuner__row" key={key}>
      <span>{name}</span>
      <Slider aria-label={name} minValue={min} maxValue={max} step={step} value={current}
        onChange={v => change(key, Array.isArray(v) ? v[0] : v)} onChangeEnd={() => play()}>
        <Slider.Track><Slider.Fill /><span aria-hidden="true" className="motion-tuner__mark" style={{ left: `${(initial - min) / (max - min) * 100}%` }} /><Slider.Thumb /></Slider.Track>
      </Slider>
      <output>{name === 'Bounce' ? `+${((peak[1] - 1) * 100).toFixed(1)}%` : `${current}${unit}`}</output>
    </div>;
  };

  if (!shown) return null;
  return <div className="motion-tuner" data-motion-tuner data-react-aria-top-layer>
    {!open ? <Button size="sm" variant="secondary" onPress={() => setOpen(true)}>Motion</Button> : <section aria-label="Motion tuning" className="motion-tuner__panel">
      <header><strong>Motion tuning</strong><Button size="sm" variant="tertiary" onPress={() => setOpen(false)}>Close</Button></header>
      <Tabs selectedKey={String(tab)} onSelectionChange={key => { setTab(Number(key)); setStatus(''); }}>
        <Tabs.ListContainer><Tabs.List aria-label="Motion presets">{presets.map((item, index) =>
          <Tabs.Tab id={String(index)} key={item.label}><Tabs.Indicator />{item.label}</Tabs.Tab>)}</Tabs.List></Tabs.ListContainer>
        {presets.map((item, index) => <Tabs.Panel key={item.label} id={String(index)}>{index === tab && <>
          {preset.rows.map(row)}{row(['Speed', 'speed', 1, .5, 2, .05, '×'])}
          <svg className="motion-tuner__curve" viewBox="0 0 240 76" role="img" aria-label={`Motion curve, peak at ${Math.round(peak[0] * ms)} milliseconds`}>
            <path d="M 5 63 H 235 M 5 22 H 235" stroke="currentColor" opacity=".25" fill="none" />
            <polyline points={samples.map(([x, y]) => `${5 + x * 230},${63 - y * 41}`).join(' ')} fill="none" stroke="currentColor" strokeWidth="2" />
            <circle cx={5 + peak[0] * 230} cy={63 - peak[1] * 41} r="3" fill="currentColor" />
          </svg>
          <small>Peak +{((peak[1] - 1) * 100).toFixed(1)}% at {Math.round(peak[0] * ms)} ms</small>
        </>}</Tabs.Panel>)}
      </Tabs>
      <footer>
        <ToggleButtonGroup aria-label="Replay speed" selectionMode="single" disallowEmptySelection selectedKeys={[String(rate)]}
          onSelectionChange={keys => setRate(Number([...keys][0]) || 1)}>
          <ToggleButton id="1" size="sm">1×</ToggleButton><ToggleButton id="0.25" size="sm">0.25×</ToggleButton>
        </ToggleButtonGroup>
        <Button size="sm" onPress={() => play()}>Replay</Button>
        {Object.keys(values).length > 0 && <Button size="sm" variant="tertiary" onPress={() => { setSettings(previous => ({ ...previous, [tab]: {} })); play(true); }}>Reset</Button>}
        <Button size="sm" variant="tertiary" onPress={() => void copy()}>Copy</Button>
      </footer>
      {status && <small role="status">{status}</small>}
    </section>}
  </div>;
}
