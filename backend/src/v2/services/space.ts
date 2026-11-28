// SpaceService（26.11.2 新增）— 本 fork 暂无 Space 概念，仅注册最小存根，
// 保证前端启动与只读浏览不会因 unimplemented 报错。
import { rpc } from "../router";
import { invalidArgument } from "../connect";
import { parseName } from "../store";

rpc("SpaceService", "ListSpaces", "required", async (_req, _ctx) => {
  return { spaces: [], nextPageToken: "" };
});

// 前端偶发按用户查询邀请（users/{user}/spaceInvitations），返回空列表即可。
rpc("SpaceService", "ListUserSpaceInvitations", "required", async (req, ctx) => {
  const username = parseName(req.parent, "users");
  if (!username) throw invalidArgument(`invalid parent: ${req.parent}`);
  return { spaceInvitations: [], nextPageToken: "" };
});
