/** Optional Lua helpers; gameplay meaning is explicit and lives in reviewed game code. */
export const templates = {
  'top-down': `-- Naucto AI optional tile movement helper. Units: tiles.
-- Install only through a reviewed code proposal.
-- Fill this table with the sprite numbers that are solid (render_sheet shows them).
local solid_tiles = {}

local function walkable(tx, ty)
  if tx < 0 or ty < 0 or tx >= map.width() or ty >= map.height() then
    return false
  end
  return not solid_tiles[map.get(tx, ty)]
end

local function try_step(player, dx, dy)
  local tx, ty = player.tx + dx, player.ty + dy
  if walkable(tx, ty) then player.tx, player.ty = tx, ty end
end
-- Example: try_step(player, 1, 0)
-- Render the player at player.tx * 8, player.ty * 8.
`,
  platformer: `-- Naucto AI optional platformer helper. Units: tiles and seconds.
-- Match these values when requesting reference-profile validation.
-- Install only through a reviewed code proposal.
local physics = { speed = 3, jump = 6, gravity = 20, width = 0.75, height = 1 }
local solid_tiles = {} -- confirmed SOLID sprite numbers only

local function clear(x, y)
  if x < 0 or y < 0 or x + physics.width > map.width()
     or y + physics.height > map.height() then return false end
  for ty = math.floor(y), math.floor(y + physics.height - 0.000001) do
    for tx = math.floor(x), math.floor(x + physics.width - 0.000001) do
      if solid_tiles[map.get(tx, ty)] then return false end
    end
  end
  return true
end

local function step_player(player, direction, jump_pressed, dt)
  dt = math.min(dt, 1 / 15)
  local grounded = clear(player.x, player.y) and not clear(player.x, player.y + 0.01)
  if jump_pressed and grounded then player.vy = -physics.jump end
  local steps = math.max(1, math.ceil(dt * 240))
  local step = dt / steps
  for i = 1, steps do
    local nx = player.x + direction * physics.speed * step
    if clear(nx, player.y) then player.x = nx end
    player.vy = math.min(30, player.vy + physics.gravity * step)
    local ny = player.y + player.vy * step
    if clear(player.x, ny) then player.y = ny else player.vy = 0 end
  end
end
-- Example: step_player(player, direction, jump_pressed, dt)
-- The bounded MCP solver is approximate; playtest the actual game as well.
`,
  levels: `-- Naucto AI optional level helper. Maps are numbered from 1 in the MAP tab's order.
-- Install only through a reviewed code proposal; markers are explicit, never guessed from art.
local levels = {
  -- { map = 1, spawn = { tx = 2, ty = 10 }, exit = { tx = 60, ty = 4 } },
}
local current = 1

local function level() return levels[current] end

local function start_level(index, player)
  current = index
  local spawn = level().spawn
  player.x, player.y = spawn.tx, spawn.ty
end

-- Call after moving the player (positions in tiles).
local function check_exit(player)
  local exit = level().exit
  if math.floor(player.x) == exit.tx and math.floor(player.y) == exit.ty then
    if levels[current + 1] then start_level(current + 1, player) else return "finished" end
  end
end

local function draw_level()
  map.draw(0, 0, 0, 0, map.width(level().map), map.height(level().map), level().map)
end
-- Pass level().map as the last argument to map.get/map.width/map.height as well.
`,
  timing: `-- Naucto AI optional timing helper: timers, waits, tweens, shake and hitstop.
-- Units: seconds (the game steps 1/60 s at a time). Put it in a tab of its own, before
-- the game's tabs, and call motion.update() first thing in _update.
-- Install only through a reviewed code proposal.
motion = { time = 0, scale = 1, stop = 0, shake_left = 0, shake_len = 0, shake_amp = 0 }
local DT = 1 / 60
local EPS = 1e-6 -- 15 steps of 1/60 fall just short of 0.25 in floating point
local timers, tasks, tweens = {}, {}, {}

-- Easing: each curve is its "in" shape (slow start); "out" mirrors it (slow end).
local function bounce(t)
  if t < 1 / 2.75 then return 7.5625 * t * t end
  if t < 2 / 2.75 then t = t - 1.5 / 2.75 return 7.5625 * t * t + 0.75 end
  if t < 2.5 / 2.75 then t = t - 2.25 / 2.75 return 7.5625 * t * t + 0.9375 end
  t = t - 2.625 / 2.75 return 7.5625 * t * t + 0.984375
end
local curves = {
  linear = function(t) return t end,
  sine = function(t) return 1 - math.cos(t * math.pi / 2) end,
  quad = function(t) return t * t end,
  cubic = function(t) return t * t * t end,
  back = function(t) return t * t * (2.70158 * t - 1.70158) end, -- overshoots
  bounce = function(t) return 1 - bounce(1 - t) end,
}
function motion.ease(t, curve, mode)
  local f = curves[curve or "quad"]
  if mode == "in" then return f(t) end
  if mode == "in_out" then
    if t < 0.5 then return f(2 * t) / 2 end
    return 1 - f(2 - 2 * t) / 2
  end
  return 1 - f(1 - t) -- "out", the default: fast start, gentle stop
end

-- Timers: run fn after seconds, or every seconds. Keep the handle to cancel it.
function motion.after(seconds, fn)
  local h = { left = seconds, fn = fn }
  timers[#timers + 1] = h
  return h
end
function motion.every(seconds, fn)
  local h = motion.after(seconds, fn)
  h.every = seconds
  return h
end
function motion.cancel(h) if h then h.dead = true end end

-- Tween obj[key] to to over seconds. A new tween on the same obj and key replaces
-- the running one, so quick presses never leave two tweens fighting.
function motion.tween(obj, key, to, seconds, curve, mode, done)
  if type(obj[key]) ~= "number" then
    error("motion.tween: " .. tostring(key) .. " is not a number yet; give it a starting value", 2)
  end
  for _, old in ipairs(tweens) do
    if old.obj == obj and old.key == key then old.dead = true end
  end
  local h = { obj = obj, key = key, from = obj[key], to = to, len = seconds, t = 0,
    curve = curve, mode = mode, done = done }
  tweens[#tweens + 1] = h
  return h
end

-- Tasks: a function that can wait, written top to bottom (a cutscene, a spawn wave).
function motion.go(fn)
  local h = { co = coroutine.create(fn), wait = 0 }
  tasks[#tasks + 1] = h
  return h
end
-- Inside a task only.
function motion.wait(seconds) coroutine.yield(seconds or 0) end
function motion.wait_until(test) while not test() do coroutine.yield(0) end end
function motion.wait_tween(h) while not h.dead do coroutine.yield(0) end end

-- Juice.
function motion.shake(amount, seconds)
  if amount >= motion.shake_amp * motion.shake_left / math.max(motion.shake_len, DT) then
    motion.shake_amp, motion.shake_left, motion.shake_len = amount, seconds, seconds
  end
end
function motion.hitstop(seconds) motion.stop = math.max(motion.stop, seconds) end
-- Where to put the camera this frame: gfx.camera(cam_x + ox, cam_y + oy).
function motion.shake_offset()
  if motion.shake_left <= 0 then return 0, 0 end
  local a = motion.shake_amp * motion.shake_left / motion.shake_len
  return math.floor((math.random() * 2 - 1) * a + 0.5), math.floor((math.random() * 2 - 1) * a + 0.5)
end

-- Advance everything by one step. Returns false during a hitstop: skip the game's own
-- update then, so the world freezes while the effects keep drawing.
function motion.update()
  if motion.shake_left > 0 then motion.shake_left = motion.shake_left - DT end
  if motion.stop > EPS then
    motion.stop = motion.stop - DT
    return false
  end
  local dt = DT * motion.scale
  motion.time = motion.time + dt

  for _, h in ipairs(timers) do
    if not h.dead then
      h.left = h.left - dt
      if h.left <= EPS then
        if h.every then h.left = h.left + h.every else h.dead = true end
        h.fn()
      end
    end
  end
  for _, h in ipairs(tweens) do
    if not h.dead then
      h.t = h.t + dt
      local k = h.t < h.len - EPS and motion.ease(h.t / h.len, h.curve, h.mode) or 1
      h.obj[h.key] = h.from + (h.to - h.from) * k
      if h.t >= h.len - EPS then
        h.dead = true
        if h.done then h.done() end
      end
    end
  end
  for _, h in ipairs(tasks) do
    if not h.dead then
      h.wait = h.wait - dt
      if h.wait <= EPS then
        local ok, wait = coroutine.resume(h.co)
        if not ok then error(wait, 0) end
        if coroutine.status(h.co) == "dead" then h.dead = true else h.wait = wait or 0 end
      end
    end
  end

  -- Drop what finished, keeping the order things were started in.
  for _, list in ipairs({ timers, tweens, tasks }) do
    local n = 0
    for i = 1, #list do
      if not list[i].dead then n = n + 1; list[n] = list[i] end
    end
    for i = #list, n + 1, -1 do list[i] = nil end
  end
  return true
end
-- Examples:
--   motion.tween(menu, "cursor_y", 40 + row * 12, 0.15, "back", "out")
--   local spawner = motion.every(2, spawn_enemy)        motion.cancel(spawner)
--   motion.go(function()
--     banner.text = "READY" motion.wait(1) banner.text = "GO!"
--     motion.wait_until(function() return boss.hp <= 0 end)
--     motion.wait_tween(motion.tween(fade, "k", 1, 0.5, "cubic", "in"))
--   end)
--   On a hit: motion.hitstop(0.05) motion.shake(3, 0.2)
`,
};
