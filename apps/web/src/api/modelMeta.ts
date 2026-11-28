import { configureModelMetaStorage } from '@wangke/study-core/model/meta';

// This adapter only persists the public models.dev catalog. Provider discovery
// and saved model overrides do not enter this storage.
const PUBLIC_CATALOG_KEY = 'wangke-model-meta';
configureModelMetaStorage({
  getItem: key => key === PUBLIC_CATALOG_KEY ? localStorage.getItem(key) : null,
  setItem: (key, value) => { if (key === PUBLIC_CATALOG_KEY) localStorage.setItem(key, value); },
});
export * from '@wangke/study-core/model/meta';
