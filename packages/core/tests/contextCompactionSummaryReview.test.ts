import {it,expect} from "vitest";
import {TurnOrchestrator} from "../src/orchestrator.js";
import {Transcript} from "../src/transcript.js";
import {provider,text,summary} from "./compactionReview.helpers.js";
it("does not accept a summary truncated by the output token limit",async()=>{
 const {generate}=provider([{message:text("hello")},{message:text("Goal: do work.\nNext: unfinished"),finishReason:"length"},{message:text(summary)}]);
 const t=new Transcript();const o=new TurnOrchestrator({generate,tools:[],transcript:t,systemMessage:"rules",getContextSize:()=>16000});
 await o.runTurn("work");await o.compact();
 expect(t.all().find(e=>e.type==="context_handoff")).toMatchObject({message:expect.stringContaining(summary)});
});
it("declines an oversized manual compaction and preserves the conversation",async()=>{
 const {generate,sent}=provider([{message:text("hello")},{message:text("Goal: " + "context ".repeat(3000) + "\nNext: work")},{message:text("after")}]);
 const t=new Transcript();const o=new TurnOrchestrator({generate,tools:[],transcript:t,systemMessage:"rules",getContextSize:()=>4096});
 await o.runTurn("work");const r=await o.compact();
 expect(r.compacted).toBe(false);expect(t.all().filter(e=>e.type==="context_handoff")).toHaveLength(0);
 await o.runTurn("continue");expect(JSON.stringify(sent.at(-1))).toContain("hello");
});
