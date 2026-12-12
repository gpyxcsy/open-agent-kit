#!/usr/bin/env python3
"""Patch the Feishu UI in the enterprise profile's dsh-im 5.12.0 bundle.

Pass the installed @xmanrui/dsh-im/lib/index.js as the positional argument.
The patch is checked with Node before the installed file is replaced.
"""

import argparse
import os
from pathlib import Path
import re
import shutil
import subprocess
from tempfile import NamedTemporaryFile


_MARKER = '/* OAK Feishu card UI v11 */'
# These delimiters are from the bundle pinned in setup_feishu_vm2.sh. Keep the
# patch inside the Feishu card renderers and bridge in this multi-channel bundle.
_CARD_START = 'function II(n){return{tag:"plain_text",content:String(n)}}'
_CARD_END = 'import{mkdir as zZe,readFile as WZe,rename as VZe,writeFile as ZZe}'
_BRIDGE_START = 'var RT=class{#e;#t;#A;#r;#a;#l;#n;#g;'
_BRIDGE_END = 'import{spawn as AXe}from"node:child_process"'
_CONTEXT_NOTICE = re.compile(r'已注入会话上下文|\\u5DF2\\u6CE8\\u5165\\u4F1A\\u8BDD\\u4E0A\\u4E0B\\u6587', re.IGNORECASE)
_DECORATIONS = '⚙📋🛠💭🤖🧠📂💬📊📖🆕⏹📐🧹🗄➕✏🔧📎⏳🔄✅❌🔐👁🔍🗂🔙▶◀➖❓📦🎮💡🧪⚠👤▸'

_FEISHU_HELPERS = r'''const _oakFeishuNames=new Map;
const _oakFeishuInflight=new Map;
async function _oakResolveFeishuSender(client,event){
  const sid=event?.sender?.sender_id?.open_id||event?.sender?.sender_id?.user_id||"";
  if(!sid||event?.sender?.sender_type==="app")return null;
  if(_oakFeishuNames.has(sid))return _oakFeishuNames.get(sid);
  const mid=event?.message?.message_id;
  if(!mid||typeof client?.im?.v1?.message?.get!=="function")return null;
  if(!_oakFeishuInflight.has(sid)){
    const p=Promise.resolve().then(async()=>{
      try{
        const res=await Promise.race([
          client.im.v1.message.get({path:{message_id:mid},params:{with_sender_name:!0,user_id_type:"open_id"}}),
          new Promise((_,rej)=>setTimeout(()=>rej(new Error("timeout")),6000))
        ]);
        const item=(Array.isArray(res?.data?.items)?res.data.items:[]).find(x=>x?.message_id===mid)||res?.data?.items?.[0];
        const name=typeof item?.sender?.sender_name==="string"?item.sender.sender_name.trim():"";
        if(name){
          if(_oakFeishuNames.size>=1000)_oakFeishuNames.delete(_oakFeishuNames.keys().next().value);
          _oakFeishuNames.set(sid,name);
          return name;
        }
      }catch{}
      return null;
    }).finally(()=>{_oakFeishuInflight.delete(sid);});
    _oakFeishuInflight.set(sid,p);
  }
  try{
    return await Promise.race([
      _oakFeishuInflight.get(sid),
      new Promise(r=>setTimeout(()=>r(null),4500))
    ]);
  }catch{return null;}
}
function _oakCachedFeishuSender(sid){return sid&&_oakFeishuNames.get(sid)||void 0;}
const _oakFeishuChats=new Map;
const _oakFeishuChatInflight=new Map;
async function _oakResolveFeishuChatName(client,chatId){
  if(!chatId)return null;
  if(_oakFeishuChats.has(chatId))return _oakFeishuChats.get(chatId);
  const getter=client?.im?.v1?.chat?.get;
  if(typeof getter!=="function")return null;
  if(!_oakFeishuChatInflight.has(chatId)){
    const p=Promise.resolve().then(async()=>{
      try{
        const res=await Promise.race([
          getter({path:{chat_id:chatId}}),
          new Promise((_,rej)=>setTimeout(()=>rej(new Error("timeout")),5000))
        ]);
        const name=typeof res?.data?.name==="string"?res.data.name.trim():"";
        if(name){
          if(_oakFeishuChats.size>=500)_oakFeishuChats.delete(_oakFeishuChats.keys().next().value);
          _oakFeishuChats.set(chatId,name);
          return name;
        }
      }catch{}
      return null;
    }).finally(()=>{_oakFeishuChatInflight.delete(chatId);});
    _oakFeishuChatInflight.set(chatId,p);
  }
  try{
    return await Promise.race([
      _oakFeishuChatInflight.get(chatId),
      new Promise(r=>setTimeout(()=>r(null),3500))
    ]);
  }catch{return null;}
}
function _oakFeishuSessionTitle(event,chatName){
  const ct=event?.message?.chat_type;
  if(ct==="p2p"){
    const sn=_oakCachedFeishuSender(event?.sender?.sender_id?.open_id||event?.sender?.sender_id?.user_id||"");
    return sn?`私聊 · ${sn}`:"私聊";
  }
  const gn=typeof chatName==="string"?chatName.trim():"";
  if(gn)return `群聊 · ${gn}`;
  const cid=typeof event?.message?.chat_id==="string"?event.message.chat_id:"";
  return cid?`群聊 · ${cid.slice(-6)}`:"群聊";
}
const _oakAckText=()=>process.env.OAK_FEISHU_ACK_TEXT||"已收到，正在思考中…";
const _oakMentionMap=new Map;
function _oakRememberMention(event,senderName){
  const sid=event?.sender?.sender_id?.open_id||event?.sender?.sender_id?.user_id||"";
  const cid=event?.message?.chat_id||"";
  const name=typeof senderName==="string"&&senderName.trim()?senderName.trim():_oakCachedFeishuSender(sid)||"";
  if(cid&&sid&&name&&sid.startsWith("ou_")){
    let m=_oakMentionMap.get(cid);
    if(!m){m=new Map;_oakMentionMap.set(cid,m);}
    m.set(name,sid);
  }
  for(const mt of event?.message?.mentions??[]){
    const mid=mt?.id?.open_id||mt?.id?.user_id||"";
    const mname=typeof mt?.name==="string"?mt.name.trim():"";
    if(cid&&mid&&mname&&mid.startsWith("ou_")){
      let m=_oakMentionMap.get(cid);
      if(!m){m=new Map;_oakMentionMap.set(cid,m);}
      m.set(mname,mid);
    }
  }
}
function _oakExpandMentions(text,chatId){
  const raw=String(text??"");
  const m=chatId?_oakMentionMap.get(chatId):null;
  if(!m||!m.size)return raw;
  const names=[...m.keys()].sort((a,b)=>b.length-a.length);
  const esc=s=>s.replace(/[.*+?^${}()|[\]\\]/g,"\\$&");
  const re=new RegExp(`(^|[\\s，,。；;:：(\\["'「（])@(?:${names.map(esc).join("|")})(?=$|[\\s，,。；;:：)\\]"'」）、!?！？])`,"gu");
  return raw.replace(re,(full,lead)=>{
    const nm=full.slice(lead.length+1);
    const oid=m.get(nm);
    return oid?`${lead}<at id=${oid}></at>`:full;
  });
}
function _oakAckCard(text){
  return JSON.stringify({
    schema:"2.0",
    config:{wide_screen_mode:!0},
    body:{
      padding:"10px 14px 10px 14px",
      elements:[{tag:"markdown",content:`<font color="grey">${String(text||_oakAckText())}</font>`}],
    },
  });
}
function _oakAnswerCards(text,chatId){
  const raw=_oakExpandMentions(String(text??"").trim()||" ",chatId);
  const refRe=/\n+(?:#{1,6}\s*参考资料[^\n]*|\*{2}参考资料\*{2}[^\n]*)\s*\n+([\s\S]+)$/u;
  const m=refRe.exec(raw);
  const mainBody=m?raw.slice(0,m.index).trim():raw;
  const refsBody=m?m[1].trim():"";
  const blocks=mainBody?[{kind:"message",text:mainBody}]:[];
  const chunks=typeof pm==="function"?pm(blocks,22000,4):[blocks];
  const list=chunks.length?chunks:[blocks];
  return list.map((chunk,idx)=>{
    const elements=[];
    for(const blk of chunk){
      const txt=typeof blk?.text==="string"?blk.text.trim():"";
      if(txt)elements.push({tag:"markdown",content:txt});
    }
    if(idx===list.length-1&&refsBody){
      elements.push({tag:"hr"});
      elements.push({tag:"markdown",content:`<font color="grey">**参考资料**\n${refsBody}</font>`});
    }
    if(elements.length===0)elements.push({tag:"markdown",content:" "});
    return JSON.stringify({
      schema:"2.0",
      config:{wide_screen_mode:!0},
      body:{padding:"12px 16px 12px 16px",elements},
    });
  });
}
'''


def _spelling(char):
    point = ord(char)
    if point <= 0xffff:
        return rf'\u{point:04X}'
    return rf'\u{{{point:X}}}'


_ESCAPED_ICONS = '|'.join(re.escape(_spelling(char)) for char in _DECORATIONS)
_ICON = rf'(?:[{_DECORATIONS}]|{_ESCAPED_ICONS})(?:\ufe0f|\\uFE0F)?'
_LABEL_OR_ICON = re.compile(
    rf'\bw\((?P<key>"(?:[^"\\]|\\.)*?{_ICON}(?:[^"\\]|\\.)*")|{_ICON}[ \t]*', re.IGNORECASE,
)
_CLEAN_LABEL = rf'''function oakFeishuCardLabel(key, ...args){{
  const label = w(key, ...args).replace(/[ \t]*[{_DECORATIONS}]\uFE0F?[ \t]*/gu, " ").trim();
  if (key === "\u2699\uFE0F \u4EFB\u52A1\u8FC7\u7A0B") {{
    if (label === "任务过程") return "执行概览";
    if (label === "Task progress") return "Execution overview";
  }}
  return label;
}}
'''


def _replace_one(source, old, new, label):
    if source.count(old) != 1:
        raise ValueError(f'Unsupported dsh-im bundle: expected one {label}')
    return source.replace(old, new, 1)


def _patch_section(source, start, end, patch):
    if source.count(start) != 1 or source.count(end) != 1:
        raise ValueError('Unsupported dsh-im bundle: Feishu module markers changed')
    left = source.index(start)
    right = source.index(end, left)
    return source[:left] + patch(source[left:right]) + source[right:]


def _clean_labels(source):
    # Keep the original i18n keys so other channels and translations still work.
    def clean(match):
        key = match['key']
        return 'oakFeishuCardLabel(' + key if key is not None else ''

    return _LABEL_OR_ICON.sub(clean, source)


def _patch_cards(cards):
    old = 't!=="sealed"&&i.push({tag:"markdown",content:`_${f1(t)}_`})'
    new = ('t!=="sealed"&&(t!=="completed"||A.length>0||i[0]?.content===" ")'
           '&&i.push({tag:"markdown",content:a?`_${f1(t)}_`:f1(t)})')
    cards = _replace_one(cards, old, new, 'streaming status footer')
    cards = _replace_one(cards, r'\u4EFB\u52A1\u8FC7\u7A0B")),template:"blue"',
                         r'\u4EFB\u52A1\u8FC7\u7A0B")),template:"grey"', 'streaming header')
    # These menu columns hold only decorative icons. The adjacent controls
    # and their callbacks stay in the same order once the columns are gone.
    cards = re.sub(rf'\bH\("{_ICON}"\),', '', cards, flags=re.IGNORECASE)
    return _CLEAN_LABEL + _clean_labels(cards)


def _patch_bridge(bridge):
    notice = re.compile(
        r'!\w+&&\(\w+\|\|\w+\)&&\(\w+\?await this\.\#\w+\([^;]{0,1100}?\}\)\);',
    )
    candidates = [m for m in notice.finditer(bridge) if len(_CONTEXT_NOTICE.findall(m[0])) == 3]
    if len(candidates) != 1:
        raise ValueError('Unsupported dsh-im bundle: context notification block changed')
    match = candidates[0]
    bridge = bridge[:match.start()] + bridge[match.end():]
    tool_marker = r'`\u2705 ${hm(t.name)'
    if bridge.count(tool_marker) != 2:
        raise ValueError('Unsupported dsh-im bundle: tool summary anchors changed')
    bridge = bridge.replace(tool_marker, r'`\u2022 ${hm(t.name)')

    # 1. Resolve Feishu sender display name & group chat title (cached) during accept(),
    #    attach to group history & contextSource payloads so the model, WAL & session titles know who/where.
    bridge = _replace_one(
        bridge,
        'accept(t){if(!this.#l||t?.message?.chat_type!=="group")return this.#st(t);let o=cm({...t,message:{...t.message,mentions:[]}},this.#e),a={...o,kind:"group",senderId:sc(t),senderIsBot:I1(t)};',
        'accept(t){return Promise.all([_oakResolveFeishuSender(this.#e,t),t?.message?.chat_type==="group"?_oakResolveFeishuChatName(this.#e,t?.message?.chat_id):Promise.resolve(null)]).then(([sn,gn])=>{_oakRememberMention(t,sn);if(gn)t._oakChatName=gn;if(!this.#l||t?.message?.chat_type!=="group")return this.#st(t);let o=cm({...t,message:{...t.message,mentions:[]}},this.#e),a={...o,kind:"group",senderId:sc(t),...(sn?{contextSource:()=>({senderName:sn})}:{}),senderIsBot:I1(t)};',
        'Feishu accept()',
    )
    bridge = _replace_one(
        bridge,
        'return Zs(this.#l,a,{channel:"feishu",scope:this.#n,groupId:t.message.chat_id,messageId:t.message.message_id,sentAt:Number(t.message.create_time),type:t.message.message_type,text:o.content,threadId:t.message.thread_id,replyToMessageId:t.message.parent_id,capability:"\\u9700\\u6388\\u6743 im:message.group_msg\\uFF1B\\u6388\\u6743\\u91C7\\u96C6\\u4E0D\\u6539\\u53D8\\u7FA4\\u56DE\\u590D\\u6A21\\u5F0F\\u3002"},{logger:this.#b}).then(()=>(t.groupHistory=a.groupHistory,this.#st(t)))}',
        'return Zs(this.#l,a,{channel:"feishu",scope:this.#n,groupId:t.message.chat_id,messageId:t.message.message_id,sentAt:Number(t.message.create_time),type:t.message.message_type,text:o.content,threadId:t.message.thread_id,replyToMessageId:t.message.parent_id,...(sn?{senderName:sn}:{}),capability:"\\u9700\\u6388\\u6743 im:message.group_msg\\uFF1B\\u6388\\u6743\\u91C7\\u96C6\\u4E0D\\u6539\\u53D8\\u7FA4\\u56DE\\u590D\\u6A21\\u5F0F\\u3002"},{logger:this.#b}).then(()=>(t.groupHistory=a.groupHistory,this.#st(t)))})}',
        'Feishu accept() tail',
    )
    if bridge.count('senderId:sc(t),chatId:t.message.chat_id,threadId:t.message.thread_id') != 3:
        raise ValueError('Unsupported dsh-im bundle: contextSource senderId anchors changed')
    bridge = bridge.replace(
        'senderId:sc(t),chatId:t.message.chat_id,threadId:t.message.thread_id',
        'senderId:sc(t),senderName:_oakCachedFeishuSender(sc(t)),...(t._oakChatName?{conversationTitle:t._oakChatName}:{}),chatId:t.message.chat_id,threadId:t.message.thread_id',
    )
    if bridge.count('titleText:t.batchSubmission?.title') != 4:
        raise ValueError('Unsupported dsh-im bundle: titleText anchors changed')
    bridge = bridge.replace(
        'titleText:t.batchSubmission?.title',
        'titleText:_oakFeishuSessionTitle(t,t._oakChatName)',
    )

    # 2. In answer-only mode (tools/thinking/narration hidden):
    #    - send crisp instant ack card first (capturing its message_id),
    #    - patch that ack card IN PLACE when the final reply arrives (zero "message recalled" clutter!),
    #    - render final reply as a clean headerless Schema 2.0 Markdown card, falling back to post if needed.
    bridge = _replace_one(
        bridge,
        'async#hr(t,o,a,{onAskComplete:e}={}){this.#$t(o);let i=t.message.chat_id,A=t.message.message_id,r=a.content,s=!1,c=q=>{s||(s=!0,g.onAskComplete?.(q),this.#eA(o),e?.())},g=await this.#pA(t,o,a),',
        'async#hr(t,o,a,{onAskComplete:e}={}){this.#$t(o);let i=t.message.chat_id,A=t.message.message_id,r=a.content,s=!1,c=q=>{s||(s=!0,g.onAskComplete?.(q),this.#eA(o),e?.())},_oakRc=vc(this.#A.currentReplyContent?.()),_oakAnswerOnly=!_oakRc.narration&&!_oakRc.tools&&!_oakRc.thinking,_oakAck=(_oakAnswerOnly&&!o.startsWith("session-"))?this.#ne(i,_oakAckCard(),{replyTo:A}).catch(()=>null):Promise.resolve(null),g=await this.#pA(t,o,a),',
        'Feishu #answerWithStepPush instant ack',
    )
    bridge = _replace_one(
        bridge,
        'G=m||b||y?null:this.#pr(o,i,A),K;try{K=await co({onNotice:q=>this.#v(i,q,{replyTo:A})',
        'G=m||b||y?null:this.#pr(o,i,A),K,_oakAckId=null;try{_oakAckId=await _oakAck;K=await co({onNotice:q=>this.#v(i,q,{replyTo:A})',
        'Feishu #answerWithStepPush ack await',
    )
    bridge = _replace_one(
        bridge,
        '}catch(q){throw await O?.finish(q),m&&(this.#H.delete(o),await this.#Ye(o,{stopped:!0})),q}',
        '}catch(q){throw _oakAckId&&await this.#ne(i,_oakAckCard("请求处理中断，请查看下方提示。"),{updateMessageId:_oakAckId,replyTo:A}).catch(()=>{}),await O?.finish(q),m&&(this.#H.delete(o),await this.#Ye(o,{stopped:!0})),q}',
        'Feishu #answerWithStepPush catch ack patch',
    )
    bridge = _replace_one(
        bridge,
        'let Y,N=null;try{let q=[],$=bce(x),Ae=-1;for(let ie=0;ie<$.length;ie+=1){let ne=$[ie],X=await this.#Ct(i,A,[[{tag:"md",text:ne}]],ne);',
        'let Y,N=null;if(y){try{let q=[],_oakList=_oakAnswerCards(x,i);for(let idx=0;idx<_oakList.length;idx+=1){let cid=await this.#ne(i,_oakList[idx],{replyTo:A,...(idx===0&&_oakAckId?{updateMessageId:_oakAckId}:{})});cid&&q.push(cid)}Y=VA({deliveryId:A,presentation:"feishu-oak-markdown-card",providerMessageIds:q}),this.#S.streamResponses=(this.#S.streamResponses??0)+1,await this.#Le(o,i,x,A);return{...await this.#Fe(i,A,K.artifacts??[],Y),textDeliveryErrors:0}}catch(ce){this.#b.warn?.("[dsh-feishu] answer markdown card failed; falling back to post:",ce?.message??String(ce))}}try{let q=[],$=bce(x),Ae=-1;for(let ie=0;ie<$.length;ie+=1){let ne=$[ie],X=await this.#Ct(i,A,[[{tag:"md",text:ne}]],ne);',
        'Feishu #answerWithStepPush clean markdown card delivery',
    )
    return _FEISHU_HELPERS + _clean_labels(bridge)


def _patch_describe(source):
    # Feishu managed-topic keys look like `group:<chatId>:managed:<msgId>` or `p2p:<openId>:managed:<msgId>`.
    # Upstream `parseGroup` / `parsePeer` (`zFe` / `JFe`) drops `:managed:` keys or fails to strip `:managed:*`.
    source = _replace_one(
        source,
        'function JFe(n){return rG(null,n)}',
        'function JFe(n){let m=n.indexOf(":managed:");return rG(null,m>0?n.slice(0,m):n)}',
        'Feishu parsePeer managed-topic key',
    )
    source = _replace_one(
        source,
        't.length===3&&t[1]==="thread"&&t[2]?{chatType:"thread",chatId:o,threadId:t[2],senderId:null}:',
        't.length===3&&(t[1]==="thread"||t[1]==="managed")&&t[2]?{chatType:"thread",chatId:o,threadId:t[2],senderId:null}:',
        'Feishu parseGroup managed-topic key',
    )
    return source


def patch_bundle(source):
    if source.startswith(_MARKER):
        return source
    if source.startswith(('/* OAK Feishu card UI v1 */', '/* OAK Feishu card UI v2 */', '/* OAK Feishu card UI v3 */', '/* OAK Feishu card UI v4 */', '/* OAK Feishu card UI v5 */', '/* OAK Feishu card UI v6 */', '/* OAK Feishu card UI v7 */', '/* OAK Feishu card UI v8 */', '/* OAK Feishu card UI v9 */', '/* OAK Feishu card UI v10 */')):
        raise ValueError('Please restore the .bak-orig backup before applying v11 patch')
    source = _patch_describe(source)
    source = _patch_section(source, _CARD_START, _CARD_END, _patch_cards)
    source = _patch_section(source, _BRIDGE_START, _BRIDGE_END, _patch_bridge)
    return _MARKER + '\n' + source


def _check_node(path, node):
    try:
        subprocess.run([node, '--check', str(path)], check=True, capture_output=True, text=True)
    except subprocess.CalledProcessError as error:
        raise ValueError(error.stderr.strip() or 'Node rejected the patched bundle') from error


def patch_file(path, node='node'):
    path = Path(path).resolve(strict=True)
    original = path.read_bytes()
    source = original.decode('utf-8')
    patched = patch_bundle(source)
    if patched == source:
        _check_node(path, node)
        return False

    backup = path.with_suffix(path.suffix + '.bak-orig')
    with NamedTemporaryFile(dir=path.parent, prefix='.oak-feishu-ui-', suffix='.mjs', delete=False) as output:
        candidate = Path(output.name)
    try:
        candidate.write_bytes(patched.encode('utf-8'))
        _check_node(candidate, node)
        shutil.copymode(path, candidate)
        try:
            with backup.open('xb') as saved:
                saved.write(original)
        except FileExistsError:
            pass
        if path.read_bytes() != original:
            raise ValueError('The installed bundle changed during the syntax check')
        os.replace(candidate, path)
    finally:
        candidate.unlink(missing_ok=True)
    return True


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('index_js', type=Path, help='Path to @xmanrui/dsh-im/lib/index.js')
    parser.add_argument('--node', default='node', help='Node executable used for the syntax check')
    args = parser.parse_args()
    try:
        node = shutil.which(args.node)
        if node is None:
            raise ValueError(f'Node executable unavailable: {args.node}')
        changed = patch_file(args.index_js, node)
    except (OSError, ValueError) as error:
        parser.exit(1, f'{error}\n')
    print('Patched Feishu card UI' if changed else 'Feishu card UI already patched')


if __name__ == '__main__':
    main()
