// Generated from src/apps/*/app.yaml. Do not edit.
import frontend0 from "../../../../src/apps/materials/frontend/index"
import frontend1 from "../../../../src/apps/assistant/frontend/index"
import frontend2 from "../../../../src/apps/delivery_probe/frontend/index"
import frontend3 from "../../../../src/apps/device_access/frontend/index"
import frontend4 from "../../../../src/apps/device_management/frontend/index"
import frontend5 from "../../../../src/apps/firewall_policy/frontend/index"
import frontend6 from "../../../../src/apps/hello_demo/frontend/index"
import frontend7 from "../../../../src/apps/inspection/frontend/index"
import frontend8 from "../../../../src/apps/rule_governance/frontend/index"
import frontend9 from "../../../../src/apps/netconf_api/frontend/index"
import frontend10 from "../../../../src/apps/official_documents/frontend/index"
import frontend11 from "../../../../src/apps/resource_ledger/frontend/index"
import frontend12 from "../../../../src/apps/scheduled_task/frontend/index"
import frontend13 from "../../../../src/apps/topology/frontend/index"
import frontend14 from "../../../../src/apps/topology_draw/frontend/index"
export const packagedApps = [{ ...{"id": "materials", "name": "资料管理", "version": "1.6.0", "icon": "document", "digest": "5431d071ab39a80e47a79d4ff37a99dc5b0ea8553038a8b57748d2266f07120c", "route": "/apps/materials", "aliases": []}, enabled: true, frontend: frontend0 },
{ ...{"id": "assistant", "name": "知识问答", "version": "0.17.1", "icon": "document", "digest": "c1afe4afd775a562fbba37f3113259e57879a584c60a75293793832f5d56a4f7", "route": "/apps/assistant", "aliases": []}, enabled: true, frontend: frontend1 },
{ ...{"id": "delivery-probe", "name": "能力包接入验证", "version": "1.1.0", "icon": "document", "digest": "b3acdcb213d4d3176c041883adc284b76222d31c6ebd81fc0928e96e27ddbc4c", "route": "/apps/delivery-probe", "aliases": []}, enabled: true, frontend: frontend2 },
{ ...{"id": "device-access", "name": "SSH 终端", "version": "0.11.1", "icon": "terminal", "digest": "636af14f4f71c1528cef9bf8e35e414c62184cc0819e4439c0cdba1323576321", "route": "/apps/device-access", "aliases": []}, enabled: true, frontend: frontend3 },
{ ...{"id": "device-management", "name": "设备管理", "version": "1.0.7", "icon": "server", "digest": "f449d7d6253a64b6927ef48c89fef24f8533eaf0e309435240a0405ceddd73d0", "route": "/apps/device-management", "aliases": []}, enabled: true, frontend: frontend4 },
{ ...{"id": "firewall-policy", "name": "防火墙策略生成", "version": "1.6.2", "icon": "shield", "digest": "bf1e57c699b4a038c241d4275efd1c2077e8440c99bbf763f55dd1c07126d109", "route": "/apps/firewall-policy", "aliases": []}, enabled: true, frontend: frontend5 },
{ ...{"id": "hello-demo", "name": "演示应用", "version": "0.2.0", "icon": "document", "digest": "63668931f7f25f05ac915387c7bec7816b22f082dc558450e29b66a356288aa1", "route": "/apps/hello-demo", "aliases": []}, enabled: true, frontend: frontend6 },
{ ...{"id": "inspection", "name": "网络巡检", "version": "1.4.20", "icon": "radar", "digest": "8ae86d71047c2de665a1923ea0ffbbb4d6622321960d1cb27983d9e9c969e4a1", "route": "/apps/inspection", "aliases": ["patrol"]}, enabled: true, frontend: frontend7 },
{ ...{"id": "rule-governance", "name": "规则治理", "version": "1.20.6", "icon": "rules", "digest": "b7f103c698db6c2003e677551411dd30c81d9fd54ae3fbf90842039960891f8e", "route": "/apps/rule-governance", "aliases": ["patrol-rules"]}, enabled: true, frontend: frontend8 },
{ ...{"id": "netconf-api", "name": "NETCONF 接口", "version": "0.20.1", "icon": "network", "digest": "f37fa06fd1b59b158f26e9b80e176bc54668027bcba4444d6c7e1d7b5da08ad2", "route": "/apps/netconf-api", "aliases": []}, enabled: true, frontend: frontend9 },
{ ...{"id": "official-documents", "name": "公文写作", "version": "1.1.0", "icon": "document", "digest": "d150c98b6ac2e79037a53dceddaad0bc3c159064015693ac86256071b10009f9", "route": "/apps/official-documents", "aliases": ["official-document"]}, enabled: import.meta.env.VITE_OFFICIAL_DOCUMENTS_ENABLED !== "false", frontend: frontend10 },
{ ...{"id": "resource-ledger", "name": "资源台账", "version": "0.4.0", "icon": "server", "digest": "946c4cc8c9bab3a7dcaae3c5f81df4a7c981532d4c35d421d13c250b01c0a347", "route": "/apps/resource-ledger", "aliases": []}, enabled: true, frontend: frontend11 },
{ ...{"id": "scheduled-task", "name": "定时任务", "version": "0.1.2", "icon": "clock", "digest": "d0af00b6fecfa0a945d5614e27349a79c2ef3421441c64e7a39e47bfe22aaaa5", "route": "/apps/scheduled-task", "aliases": []}, enabled: true, frontend: frontend12 },
{ ...{"id": "topology", "name": "网络拓扑", "version": "0.36.0", "icon": "network", "digest": "5c62238181967daf93303ff5f23b5e75576f04b2a21808035c4a9ba7a78f9332", "route": "/apps/topology", "aliases": []}, enabled: true, frontend: frontend13 },
{ ...{"id": "topology-draw", "name": "拓扑绘图", "version": "0.2.1", "icon": "network", "digest": "e2921d743b7cc4ac3f27820a55a0f25d5c471a9f963375571e1d5be59e6df375", "route": "/apps/topology-draw", "aliases": []}, enabled: true, frontend: frontend14 }]
