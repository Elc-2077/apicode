'use strict';
// 只保存与选区有关的文本。文档变更事件的偏移指向变更前，须从后向前重定位。
class Review {
  constructor(offset, selection, hunks) {
    if (!Number.isSafeInteger(offset) || offset<0 || !Array.isArray(hunks) || hunks.length>1000)
      throw Error('选区建议格式无效。');
    let end = 0;
    this.items = hunks.map((h,id)=>{
      if (!Number.isSafeInteger(h?.offset) || h.offset<end || typeof h.before!=='string' ||
          typeof h.after!=='string' || h.offset+h.before.length>selection.length ||
          selection.slice(h.offset,h.offset+h.before.length)!==h.before || h.before===h.after ||
          h.after.includes('\0') || h.after.length>96000)
        throw Error('分块内容与选区不符，未应用更改。');
      end=h.offset+h.before.length;
      return {id,offset:offset+h.offset,before:h.before,after:h.after,status:'pending'};
    });
  }

  text(h) { return h.status==='accepted' ? h.after : h.before; }
  rebase(changes) {
    const sorted = [...changes].sort((a,b)=>b.rangeOffset-a.rangeOffset);
    for (const {rangeOffset:start,rangeLength:length,text} of sorted) {
      for (const h of this.items) {
        if (h.status==='stale') continue;
        const size=this.text(h).length;
        if (!size && start===h.offset && !length) h.status='stale';
        else if (start+length<=h.offset) h.offset+=text.length-length;
        else if (start<h.offset+size || (!size && start<=h.offset)) h.status='stale';
      }
    }
  }

  prepare(id, action) {
    const h=this.items[id];
    if (!h || h.status==='stale' || !['accept','reject','undo'].includes(action) ||
        (action==='undo') === (h.status==='pending')) return null;
    const status=action==='undo'?'pending':action==='accept'?'accepted':'rejected';
    return {id,offset:h.offset,before:this.text(h),after:status==='accepted'?h.after:h.before,status};
  }

  commit(op) {
    const h=this.items[op.id];
    if (!h || h.status==='stale' || h.offset!==op.offset || this.text(h)!==op.before)
      throw Error('该分块已变化，请重新审阅。');
    const delta=op.after.length-op.before.length;
    h.status=op.status;
    for (const other of this.items) if (other.id>h.id) other.offset+=delta;
  }
}

module.exports={ Review };
