import type { ChatMessage, ToolAdapter } from "@localharness/protocol";
import { vi } from "vitest";
export const summary = "Goal: finish the original task.\nNext: verify the remaining work.";
export const text = (content: string): ChatMessage => ({ role: "assistant", content });
export const call = (id: string, path = "a.ts"): ChatMessage => ({role:"assistant",content:"",tool_calls:[{id,type:"function",function:{name:"read_file",arguments:JSON.stringify({path})}}]});
export function provider(steps: {message:ChatMessage,promptTokens?:number,finishReason?:string}[]) {
 const sent: ChatMessage[][]=[];
 const generate=vi.fn(async (messages: readonly ChatMessage[]) => {
  sent.push(structuredClone(messages)); const s=steps.shift(); if(!s) throw new Error("script exhausted");
  return {message:s.message, finishReason:s.finishReason ?? (s.message.tool_calls ? "tool_calls":"stop"),metrics:{promptTokens:s.promptTokens??100,completionTokens:0}};
 }); return {generate,sent};
}
export function cachedReader(contents: string): ToolAdapter {
 let seen=false;
 return {spec:{name:"read_file",description:"read",parameters:{type:"object",properties:{}},readonly:true},
 async execute(){const old=seen;seen=true;return {observations:[{timestamp:"t",source:old?"system":"stdout",message:old?"unchanged: see earlier read":contents}],changedPaths:[]};},
 async verify(){return {status:"success",details:"ok"};}, forgetConversation(){seen=false;}};
}
