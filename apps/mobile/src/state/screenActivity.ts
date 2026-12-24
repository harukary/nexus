import {createContext,useCallback,useContext,useState,useSyncExternalStore} from "react";
import {useFocusEffect} from "expo-router";
import {focusManager} from "@tanstack/react-query";

const subscribe=(notify:()=>void)=>focusManager.subscribe(()=>notify());
const snapshot=()=>focusManager.isFocused();
/** Tablet panes share one navigation route. Retained inactive panes must not poll. */
export const ScreenActivityContext=createContext(true);
/** Route visibility and foreground status are independent. Keep cache data visible
 * on blur, but stop polling and expensive reads until the screen is active again. */
export function useScreenActive(){
  const visible=useContext(ScreenActivityContext);
  const [focused,setFocused]=useState(false);
  useFocusEffect(useCallback(()=>{setFocused(true);return()=>setFocused(false);},[]));
  return useSyncExternalStore(subscribe,snapshot,snapshot)&&focused&&visible;
}
