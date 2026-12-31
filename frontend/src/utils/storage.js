const AUTH_KEY   = 'agrovision_auth'
const USERS_KEY  = 'agrovision_users'
const LAST_KEY   = 'agrovision_last_result'

// ── Auth helpers ─────────────────────────────────────────────────────────────
export const isLoggedIn = () => {
  try {
    const u = JSON.parse(localStorage.getItem(AUTH_KEY))
    return !!(u && u.id)
  } catch {
    return false
  }
}

export const logout = () => {
  localStorage.removeItem(AUTH_KEY)
  localStorage.removeItem(LAST_KEY)  // clear last scan so next user starts fresh
}

export const getCurrentUser = () => {
  try { return JSON.parse(localStorage.getItem(AUTH_KEY) || 'null') } catch { return null }
}

// ── User registry ─────────────────────────────────────────────────────────────
const getUsers = () => {
  try { return JSON.parse(localStorage.getItem(USERS_KEY) || '[]') } catch { return [] }
}
const saveUsers = (users) => localStorage.setItem(USERS_KEY, JSON.stringify(users))

// Passwords are never stored in plain text: salted SHA-256 hash only.
const hashPassword = async (password, salt) => {
  const data = new TextEncoder().encode(`${salt}:${password}`)
  const digest = await crypto.subtle.digest('SHA-256', data)
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('')
}
const newSalt = () => [...crypto.getRandomValues(new Uint8Array(16))]
  .map(b => b.toString(16).padStart(2, '0')).join('')

export const registerUser = async ({ name, email, password, state, phone }) => {
  const users = getUsers()
  if (users.find(u => u.email.toLowerCase() === email.toLowerCase())) {
    return { ok: false, error: 'An account with this email already exists.' }
  }
  const salt = newSalt()
  const user = {
    id: crypto.randomUUID(), name, email: email.toLowerCase(),
    passwordHash: await hashPassword(password, salt), salt,
    state: state || '', phone: phone || '',
    createdAt: new Date().toISOString()
  }
  users.push(user)
  saveUsers(users)
  const session = { id: user.id, name: user.name, email: user.email, state: user.state }
  localStorage.setItem(AUTH_KEY, JSON.stringify(session))
  return { ok: true, user: session }
}

export const loginUser = async (email, password) => {
  const users = getUsers()
  const user  = users.find(u => u.email.toLowerCase() === email.toLowerCase())
  if (!user) return { ok: false, error: 'Invalid email or password.' }
  if (user.passwordHash && user.salt) {
    if (await hashPassword(password, user.salt) !== user.passwordHash)
      return { ok: false, error: 'Invalid email or password.' }
  } else if (user.password === password) {
    // Old account with a plain-text password: upgrade it to a hash now.
    user.salt = newSalt()
    user.passwordHash = await hashPassword(password, user.salt)
    delete user.password
    saveUsers(users)
  } else {
    return { ok: false, error: 'Invalid email or password.' }
  }
  const session = { id: user.id, name: user.name, email: user.email, state: user.state }
  localStorage.setItem(AUTH_KEY, JSON.stringify(session))
  return { ok: true, user: session }
}

// ── Last result ───────────────────────────────────────────────────────────────
export const saveLastResult = (r) => { try { localStorage.setItem(LAST_KEY, JSON.stringify(r)) } catch {} }
export const getLastResult  = ()  => { try { return JSON.parse(localStorage.getItem(LAST_KEY) || 'null') } catch { return null } }

// Legacy compat
export const saveAuth = () => {}
