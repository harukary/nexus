import React, { useCallback, useEffect, useMemo } from "react";
import { AppState } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { QueryClient, QueryClientProvider, focusManager } from "@tanstack/react-query";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { ThemeProvider } from "../theme";
import { I18nProvider } from "../i18n/I18nProvider";
import { AuthProvider } from "./authStore";
import { CloudAccountProvider } from "./cloudAccount";
import { LocalStoreProvider, LocalStateStore } from "./localStore";
import { clearFileRangeCache } from "../utils/incrementalContent";
import {clearHostPreviews,clearLegacyPreviews} from "./previewCache";

const PROJECT_LAYOUT="nexus.projects.layout.v1";
async function clearProjectMetadata(serverId:string){
  const raw=await AsyncStorage.getItem(PROJECT_LAYOUT);
  if(!raw)return;
  try{
    const prefs=JSON.parse(raw);
    if(prefs&&typeof prefs==="object"&&prefs.index&&typeof prefs.index==="object"&&Object.hasOwn(prefs.index,serverId)){
      delete prefs.index[serverId];
      await AsyncStorage.setItem(PROJECT_LAYOUT,JSON.stringify(prefs));
    }
  }catch{}
}
export function AppStateProvider({ children }: { children: React.ReactNode }) {
  const localStore=useMemo(()=>new LocalStateStore(),[]);
  // onlineManager is not wired: no network state module is installed, so
  // refetchOnReconnect has no signal here. Foreground return uses focusManager.
  const queryClient=useMemo(()=>new QueryClient({
    defaultOptions:{queries:{retry:1,staleTime:15_000,gcTime:180_000,refetchOnReconnect:true,refetchOnWindowFocus:true}}
  }),[]);
  useEffect(()=>{
    clearLegacyPreviews();
    focusManager.setFocused(AppState.currentState==="active");
    const sub=AppState.addEventListener("change",state=>{
      focusManager.setFocused(state==="active");
      if(state!=="active")void localStore.flushAll();
    });
    let scheduled=false;
    const cache=queryClient.getQueryCache();
    const unsubscribe=cache.subscribe(()=>{
      if(scheduled)return;
      scheduled=true;
      queueMicrotask(()=>{
        scheduled=false;
        const unused=cache.getAll().filter(q=>q.getObserversCount()===0&&q.state.fetchStatus==="idle").sort((a,b)=>b.state.dataUpdatedAt-a.state.dataUpdatedAt);
        for(const q of unused.slice(100))cache.remove(q);
      });
    });
    return()=>{sub.remove();unsubscribe();void localStore.flushAll();};
  },[queryClient,localStore]);

  const handleClearCaches=useCallback(async(serverId:string)=>{
    // Invalidate local writes synchronously before any awaited cleanup.
    const localCleanup=localStore.clearHost(serverId);
    clearFileRangeCache(serverId);
    clearHostPreviews(serverId);
    const predicate=(query:{queryKey:readonly unknown[]})=>query.queryKey[1]===serverId;
    await queryClient.cancelQueries({predicate});
    queryClient.removeQueries({predicate});
    await Promise.all([localCleanup,clearProjectMetadata(serverId)]);
  },[queryClient,localStore]);

  return <SafeAreaProvider>
    <QueryClientProvider client={queryClient}>
      <I18nProvider><ThemeProvider>
        <AuthProvider onClearCaches={handleClearCaches}>
          <CloudAccountProvider><LocalStoreProvider store={localStore}>{children}</LocalStoreProvider></CloudAccountProvider>
        </AuthProvider>
      </ThemeProvider></I18nProvider>
    </QueryClientProvider>
  </SafeAreaProvider>;
}
