import React, { useEffect, useRef, useState, type ReactNode } from "react";
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from "react-native";
import { useInfiniteQuery } from "@tanstack/react-query";
import { ChevronDown, ChevronRight, Wrench } from "lucide-react-native";
import { MONO_FONT_FAMILY, TABULAR_NUMS, useTheme } from "../theme";
import type { NexusApiClient } from "@nexus/client/client";
import type { TimelineWorkGroup } from "@nexus/client/types";

/** The outer log follows execution unless the user explicitly changes its state. */
export function WorkLogAccordion({summaryLabel,summaryIcon,isRunning=false,reveal,children}:{
  summaryLabel:string;summaryIcon?:ReactNode;isRunning?:boolean;reveal?:number;children:ReactNode;
}){
  const {theme}=useTheme();
  const {colors}=theme;
  const [override,setOverride]=useState<boolean|null>(null);
  const latchedOpen=useRef(false);
  const defaultExpanded=theme.toolCallDefault==="expanded"||
    (theme.toolCallDefault==="summary"&&(isRunning||latchedOpen.current));
  const expanded=override??defaultExpanded;
  if(theme.toolCallDefault==="summary"&&isRunning&&override===null)latchedOpen.current=true;
  useEffect(()=>{if(reveal!==undefined)setOverride(true);},[reveal]);
  return <View style={styles.container}>
    <Pressable accessibilityRole="button" accessibilityState={{expanded}}
      onPress={()=>setOverride(!expanded)} style={styles.summaryRow}>
      <View style={[styles.dot,{backgroundColor:isRunning?colors.status.running:colors.fg.muted}]}/>
      {summaryIcon}
      <Text style={[styles.summaryText,{color:colors.fg.secondary,fontVariant:[...TABULAR_NUMS]}]}>{summaryLabel}</Text>
      {expanded?<ChevronDown size={15} color={colors.fg.muted}/>:<ChevronRight size={15} color={colors.fg.muted}/>}
    </Pressable>
    {expanded?<View style={[styles.timeline,{borderLeftColor:colors.border.subtle}]}>{children}</View>:null}
  </View>;
}

/** No native work bodies are requested until this consecutive group is opened. */
export function ToolCallsAccordion({group,client,serverId,deviceId,conversationId,reveal,labels}:{
  group:TimelineWorkGroup;client:NexusApiClient;serverId:string;deviceId?:string;conversationId:string;reveal?:number;
  labels:{tools:string;loadMore:string;retry:string;loadFailed:string};
}){
  const {theme}=useTheme();
  const {colors}=theme;
  const [expanded,setExpanded]=useState(reveal!==undefined);
  const [expandedItems,setExpandedItems]=useState<Set<number>>(()=>new Set());
  useEffect(()=>{if(reveal!==undefined)setExpanded(true);},[reveal]);
  const query=useInfiniteQuery({
    queryKey:["timeline-work",serverId,deviceId,conversationId,group.firstId],
    enabled:expanded,
    queryFn:({signal,pageParam})=>client.getTimelineWork(conversationId,{first:group.firstId,last:group.lastId,limit:50,
      ...(pageParam===null?{}:{after:pageParam})},signal),
    initialPageParam:null as number|null,
    getNextPageParam:last=>last.nextAfter??undefined,
    staleTime:0,
    gcTime:60_000,
    retry:false
  });
  const version=group.lastId+":"+group.revision;
  const priorVersion=useRef(version);
  const refetch=query.refetch;
  useEffect(()=>{
    if(priorVersion.current===version)return;
    priorVersion.current=version;
    if(expanded)void refetch();
  },[version,expanded,refetch]);
  const messages=query.data?.pages.flatMap(page=>page.messages)??[];
  return <View>
    <Pressable accessibilityRole="button" accessibilityState={{expanded}} onPress={()=>setExpanded(!expanded)}
      style={styles.summaryRow}>
      <Wrench size={14} color={group.activeCount?colors.status.running:colors.fg.muted}/>
      <Text style={[styles.summaryText,{color:colors.fg.secondary,fontVariant:[...TABULAR_NUMS]}]}>
        {labels.tools} · {group.count}
      </Text>
      {group.activeCount?<ActivityIndicator size="small" color={colors.status.running}/>:null}
      {expanded?<ChevronDown size={15} color={colors.fg.muted}/>:<ChevronRight size={15} color={colors.fg.muted}/>}
    </Pressable>
    {expanded?<View style={[styles.toolList,{borderLeftColor:colors.border.subtle}]}>
      {messages.map(message=>{
        const [headline,...lines]=message.text.split("\n");
        const detailOpen=expandedItems.has(message.messageId);
        const toggleItem=()=>setExpandedItems(previous=>{
          const next=new Set(previous);
          if(next.has(message.messageId))next.delete(message.messageId);else next.add(message.messageId);
          return next;
        });
        const collapsible=lines.length>1;
        return <Pressable key={message.messageId} disabled={!collapsible}
          accessibilityRole={collapsible?"button":undefined}
          accessibilityState={collapsible?{expanded:detailOpen}:undefined}
          onPress={collapsible?toggleItem:undefined} style={styles.itemRow}>
          <Wrench size={13} color={colors.fg.muted} strokeWidth={1.75}/>
          <View style={{flex:1,gap:2}}>
            <Text selectable={!collapsible} style={{color:colors.fg.secondary,fontSize:13,fontWeight:"500"}}>{headline||message.kind}</Text>
            {lines.length?<Text selectable={!collapsible||detailOpen} style={{color:colors.fg.muted,fontSize:12,fontFamily:MONO_FONT_FAMILY}}>
              {detailOpen?lines.join("\n"):`${lines[0]}${collapsible?` … (+${lines.length-1})`:""}`}
            </Text>:null}
          </View>
          {collapsible?(detailOpen?<ChevronDown size={15} color={colors.fg.muted}/>:<ChevronRight size={15} color={colors.fg.muted}/>):null}
        </Pressable>;
      })}
      {query.isPending||query.isFetchingNextPage?<ActivityIndicator size="small" color={colors.fg.muted}/>:null}
      {query.isError?<Pressable accessibilityRole="button" onPress={()=>void(query.isFetchNextPageError?query.fetchNextPage():query.refetch())} style={styles.summaryRow}>
        <Text style={{color:colors.accent.text,fontSize:12}}>{labels.loadFailed} · {labels.retry}</Text>
      </Pressable>:query.hasNextPage?<Pressable accessibilityRole="button" disabled={query.isFetching}
        onPress={()=>void query.fetchNextPage()} style={styles.summaryRow}>
        <Text style={{color:colors.accent.text,fontSize:12}}>{labels.loadMore}</Text>
      </Pressable>:null}
    </View>:null}
  </View>;
}

const styles=StyleSheet.create({
  container:{gap:2},
  summaryRow:{flexDirection:"row",alignItems:"center",gap:8,minHeight:44},
  dot:{width:6,height:6,borderRadius:3},
  summaryText:{flex:1,fontSize:13,fontWeight:"500"},
  timeline:{marginLeft:6,paddingLeft:12,borderLeftWidth:1,gap:8,marginTop:4},
  toolList:{marginLeft:6,paddingLeft:12,borderLeftWidth:1,gap:8},
  itemRow:{flexDirection:"row",alignItems:"flex-start",gap:8}
});
