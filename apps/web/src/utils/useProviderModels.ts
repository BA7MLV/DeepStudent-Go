import { useCallback, useEffect, useRef, useState } from 'react';
import type { Provider } from '../store/settings';
import { modelListCacheKey, modelListIdentity, pruneModelLists, readModelList, type ModelListConnection } from '../api/modelListCache';
import { discoverModels } from '../api/modelDiscovery';
import type { DiscoveredModel } from '../api/modelDiscoveryData';
import { ApiError } from '../api/siliconflow';
import { isTypeSafeConnection, typeSafeFallbackModels } from '../api/typeSafeModels';
import { accountLifecycle } from '../client/account-lifecycle';

function discoveryFailure(error: unknown) {
  if (error instanceof ApiError) {
    if (error.status === 401) return '供应商拒绝了当前凭据，请检查 API Key 并保存连接后重试。';
    if (error.status === 403) return '当前凭据没有访问模型列表的权限，请检查账号权限；也可手动添加已获授权的模型。';
    if (error.status === 451) return '供应商拒绝了模型目录请求（HTTP 451，通常与地区或账号访问限制有关）；可使用已知模型并测试连接。';
    if ([404, 405, 501].includes(error.status)) return '接口未提供模型列表，请确认 API 地址，或手动添加已获授权的模型。';
    if (error.status === 429) return '供应商请求频率或配额受限，请稍后重试。';
  }
  return `${error instanceof Error ? error.message : String(error)}。可重试，或手动添加已获授权的模型。`;
}

interface DiscoveryState {
  ids?: string[];
  models?: DiscoveredModel[];
  fallback?: boolean;
  note?: string;
  loading: boolean;
}
export type DiscoveryProvider = Provider & ModelListConnection;

/** 进入供应商详情时默认拉取接口列表；缓存和发现结果不自动加入模型库。 */
export function useProviderModels(providers: DiscoveryProvider[], selectedProviderId: string | null) {
  const account = accountLifecycle.current();
  const [states, setStates] = useState<Record<string, DiscoveryState>>({});
  const lifecycle = useRef<AbortController | null>(null);
  const sequences = useRef(new Map<string, number>());
  const providersRef = useRef(providers);
  providersRef.current = providers;
  const providersKey = JSON.stringify(providers.map((p) => [p.id, modelListIdentity(p)]));
  const selected = providers.find((p) => p.id === selectedProviderId);
  const selectedIdentity = selected ? modelListIdentity(selected) : '';

  const refresh = useCallback(async (provider: DiscoveryProvider, signal = lifecycle.current?.signal) => {
    if (!signal || signal.aborted || !account?.current()) return null;
    const identity = modelListIdentity(provider);
    const sequence = (sequences.current.get(identity) ?? 0) + 1;
    sequences.current.set(identity, sequence);
    const current = () => account.current() && !signal.aborted && sequences.current.get(identity) === sequence
      && providersRef.current.some((p) => p.id === provider.id && modelListIdentity(p) === identity);
    setStates((prev) => ({ ...prev, [identity]: { ...prev[identity], loading: true } }));
    try {
      const ids = await discoverModels(provider, signal);
      if (!current()) return null;
      const key = await modelListCacheKey(provider);
      if (!current()) return null;
      const cached = readModelList(account, key);
      setStates((prev) => ({ ...prev, [identity]: { ids, models: cached?.models, fallback: false, note: `${ids.length} 个可用模型（列表不代表调用测试通过）`, loading: false } }));
      return ids;
    } catch (error) {
      if (signal.aborted && sequences.current.get(identity) === sequence) {
        setStates((prev) => ({ ...prev, [identity]: { ...prev[identity], loading: false } }));
      }
      if (!current()) return null;
      if (error instanceof ApiError && error.status === 451 && isTypeSafeConnection(provider)) {
        const models = typeSafeFallbackModels();
        const ids = models.map((model) => model.id);
        setStates((prev) => ({ ...prev, [identity]: { ids, models, fallback: true, loading: false,
          note: 'TypeSafe 的模型目录返回 HTTP 451；以下是本机已知模型，不代表当前 Key 已获授权，请添加后测试决策连接。' } }));
        return ids;
      }
      setStates((prev) => ({ ...prev, [identity]: { ...prev[identity], loading: false,
        note: `拉取失败：${discoveryFailure(error)}` } }));
      throw error;
    }
  }, [account]);

  useEffect(() => {
    if (!account?.current()) return;
    const controller = new AbortController();
    lifecycle.current = controller;
    const unown = account.own(() => controller.abort());
    return () => { unown(); controller.abort(); };
  }, [account, selectedProviderId, selectedIdentity]);

  useEffect(() => {
    if (!account?.current()) return;
    const controller = new AbortController();
    const configured = providersRef.current.filter((p) => p.baseUrl.trim() && (p.apiKey.trim() || p.credentials === 'include'));
    void (async () => {
      const keys = await Promise.all(configured.map(modelListCacheKey));
      if (controller.signal.aborted || !account.current()) return;
      pruneModelLists(account, keys);
      setStates((prev) => {
        if (controller.signal.aborted || !account.current()) return prev;
        const next: Record<string, DiscoveryState> = {};
        configured.forEach((p, index) => {
          const identity = modelListIdentity(p);
          const cached = readModelList(account, keys[index]);
          next[identity] = { ...prev[identity], ids: prev[identity]?.ids ?? cached?.ids, models: prev[identity]?.models ?? cached?.models,
            loading: prev[identity]?.loading ?? false,
            note: prev[identity]?.note ?? (cached ? `${cached.ids.length} 个模型 · ${cached.stale ? '过期缓存' : '缓存'}` : undefined) };
        });
        return next;
      });
    })().catch((error) => {
      if (controller.signal.aborted) return;
      // 缓存读取失败不能中断默认的接口请求。
      console.warn('读取模型缓存失败', error);
    });
    return () => controller.abort();
    // 恢复各连接缓存；其他供应商的修改不应取消当前请求。
  }, [account, providersKey]);

  // 云端身份只在保存连接后改变；本机输入 Key 时不按每个字符自动请求。
  const savedConnectionIdentity = selected?.credentials === 'include' ? modelListIdentity(selected) : '';
  useEffect(() => {
    const provider = providersRef.current.find((p) => p.id === selectedProviderId);
    if (!provider?.baseUrl.trim() || (!provider.apiKey.trim() && provider.credentials !== 'include')) return;
    void refresh(provider).catch(() => {});
  }, [selectedProviderId, savedConnectionIdentity, refresh]);

  const modelOptions: Record<string, string[]> = {};
  const discoveredModels: Record<string, DiscoveredModel[]> = {};
  const discoveredModelFallback: Record<string, boolean> = {};
  const providerNotes: Record<string, string> = {};
  for (const p of providers) {
    const state = states[modelListIdentity(p)];
    if (state?.ids) modelOptions[p.id] = state.ids;
    if (state?.models) discoveredModels[p.id] = state.models;
    if (state?.fallback) discoveredModelFallback[p.id] = true;
    if (state?.note) providerNotes[p.id] = state.note;
  }
  return { modelOptions, discoveredModels, discoveredModelFallback, providerNotes, refresh, checking: selected ? states[modelListIdentity(selected)]?.loading ?? false : false };
}
