/* 日程 v3 效果图 · 公共示例数据（月/周/列表共用，均为编造数据） */
const NOW_DAY='2026-12-03', NOW_MIN=20*60+38;
const T=[
  {id:'core', name:'核心交换机例行巡检', short:'核心交换机', who:'王东', freq:'每天 02:00', at:[120], scope:'核心交换机组 · 12 台', dur:[13,24]},
  {id:'branch',name:'分支机构接入巡检', short:'分支接入', who:'李静', freq:'每天 03:30', at:[210], scope:'分支机构 · 48 台', dur:[3,40]},
  {id:'arch', name:'巡检报告归档', short:'报告归档', who:'王东', freq:'每周日 04:00', at:[240], dow:[0], scope:'巡检报告 · 本周', dur:[0,36]},
  {id:'dmz',  name:'DMZ 区连通性巡检', short:'DMZ 区', who:'张伟', freq:'每天 06 / 14 / 22 点', at:[360,840,1320], scope:'DMZ 区 · 4 台', dur:[1,48]},
  {id:'fw',   name:'防火墙策略例检', short:'防火墙例检', who:'张伟', freq:'工作日 09:00', at:[540], dow:[1,2,3,4,5], scope:'USG 防火墙 · 3 台', dur:[2,5]},
  {id:'dc',   name:'数据中心出口巡检', short:'DC 出口', who:'王东', freq:'每天 23:00', at:[1380], scope:'出口设备 · 6 台', dur:[5,12]},
  {id:'link', name:'出口链路探测', who:'王东', freq:'每 15 分钟', every:15, hf:true, scope:'出口链路 · 4 条'},
  {id:'bgp',  name:'BGP 邻居状态检查', who:'张伟', freq:'每小时', every:60, hf:true, scope:'边界路由器 · 2 台'},
  {id:'bak',  name:'配置备份', who:'李静', freq:'每 2 小时', every:120, hf:true, pausedFrom:'2026-12-02', scope:'全网 · 71 台'},
];
const OV={'2026-12-01|fw|540':'stop','2026-12-02|dmz|1320':'fail','2026-12-03|branch|210':'fail',
  '2026-12-03|link|555':'skip','2026-11-30|link|90':'skip','2026-12-02|bgp|480':'skip'};
const key=d=>`${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
const hm=m=>`${String(m/60|0).padStart(2,'0')}:${String(m%60).padStart(2,'0')}`;
const WD=['周日','周一','周二','周三','周四','周五','周六'];
const LABEL={ok:'成功',fail:'失败',stop:'已停止',skip:'已跳过',plan:'计划中'};
function runsOf(t,d){
  const k=key(d);
  if(t.dow && !t.dow.includes(d.getDay())) return [];
  if(t.pausedFrom && k>=t.pausedFrom) return [];
  const mins=t.every?Array.from({length:1440/t.every},(_,i)=>i*t.every):t.at;
  return mins.map(m=>{
    const past=k<NOW_DAY||(k===NOW_DAY&&m<=NOW_MIN);
    return {m,s:past?(OV[`${k}|${t.id}|${m}`]||'ok'):'plan'};
  });
}
function renderSide(){
  document.querySelector('.side').innerHTML=`
  <div class="brand"><div class="logo"><i></i></div><div><b>NetOps Agent</b><small>AGENT WORKSPACE</small></div></div>
  <div class="nav"><svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>搜索<span class="k">Ctrl K</span></div>
  <div class="nav"><svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>新建聊天</div>
  <div class="nav on"><svg viewBox="0 0 24 24"><rect x="3.5" y="5" width="17" height="15.5" rx="3"/><path d="M3.5 10h17M8 3v4M16 3v4"/></svg>日程</div>
  <div class="nav"><svg viewBox="0 0 24 24"><path d="M12 3 3 8l9 5 9-5-9-5ZM3 13l9 5 9-5"/></svg>Skills</div>
  <div class="nav"><svg viewBox="0 0 24 24"><path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2Z"/></svg>网盘</div>
  <div class="grp">今天</div>
  <div class="hist">核心交换机巡检报告解读</div>
  <div class="hist">分支接入设备超时排查</div>
  <div class="grp">前 7 天</div>
  <div class="hist">防火墙策略变更评审</div>
  <div class="hist">出口路由收敛测试复盘</div>
  <div class="hist">生成全网拓扑图</div>
  <div class="me"><div class="av">王</div><div><b>王东</b><small>wangdong@corp.net</small></div></div>`;
}
const CHEV='<svg viewBox="0 0 10 10"><path d="m2 4 3 3 3-3"/></svg>';
