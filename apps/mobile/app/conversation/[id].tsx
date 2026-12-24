import React from "react";
import { useLocalSearchParams, useRouter } from "expo-router";
import { ConversationShell } from "../../src/features/conversation/ConversationShell";
import { HostScope, useAuth } from "../../src/state/authStore";
import { Text, View } from "react-native";
import { conversationRouteParams } from "../../src/utils/conversationNavigation";
export default function ConversationRoute(){
 const {id,serverId,anchor,focus}=useLocalSearchParams<{id:string;serverId:string;anchor?:string;focus?:string}>();const router=useRouter();const {hosts}=useAuth();
 const target=typeof serverId==="string"?serverId:hosts.length===1?hosts[0].profile.serverId:"";
 const goBack=()=>{if(router.canGoBack())router.back();else router.replace("/(tabs)");};
 if(!hosts.some(h=>h.profile.serverId===target&&h.client)||typeof id!=="string")return <View style={{flex:1,justifyContent:"center",padding:20}}><Text onPress={goBack}>Host unavailable · Back</Text></View>;
 return <HostScope serverId={target}><ConversationShell key={JSON.stringify([target,id,anchor,focus])} conversationId={id} focus={focus==="interaction"||focus==="latest"?focus:undefined} anchorMessageId={anchor && Number.isSafeInteger(Number(anchor)) ? Number(anchor) : undefined} onBack={goBack} onOpenConversation={(nextId,messageId,replace)=>router[replace?"replace":"push"]({pathname:"/conversation/[id]",params:conversationRouteParams({serverId:target,conversationId:nextId,anchorMessageId:messageId})})}/></HostScope>;
}
