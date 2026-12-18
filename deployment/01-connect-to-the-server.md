# 01 · Connect to the server

You need **one** of these two ways in. Ask the server admin which one you have been given.

| Way | What you need from the admin | Can copy files? |
|---|---|---|
| A. SSH (most common) | the server address and a key file (ends in `.pem`) | yes (`scp`) |
| B. AWS Session Manager | an AWS login with access to the server, and the server's instance ID | no |

Password login and direct `root` login are switched off on this server. Without the key (or AWS access) you
cannot get in, and that is on purpose.

---

## A. SSH with a key file

### Step 1: put the key file somewhere safe (once)

Save the `.pem` file in a folder only you use, for example `keys` in your home folder. Never e-mail it on,
never put it in Git.

**Mac or Linux**: open the **Terminal** app and make the key private (SSH refuses keys others can read):

```bash
mkdir -p ~/keys && chmod 700 ~/keys
```

```bash
chmod 400 ~/keys/<KEY_FILE>.pem
```

**Windows 10/11**: open **PowerShell** (Start menu → type `PowerShell`). OpenSSH is built in. Make the key
private:

```powershell
icacls "$env:USERPROFILE\keys\<KEY_FILE>.pem" /inheritance:r /grant:r "$($env:USERNAME):(R)"
```

### Step 2: log in

Mac or Linux:

```bash
ssh -i ~/keys/<KEY_FILE>.pem ubuntu@<SERVER_ADDRESS>
```

Windows PowerShell:

```powershell
ssh -i "$env:USERPROFILE\keys\<KEY_FILE>.pem" ubuntu@<SERVER_ADDRESS>
```

The very first time it asks `Are you sure you want to continue connecting (yes/no/[fingerprint])?`
Type `yes` and press Enter.

**You are in** when the last line looks like this (the part after `@` is the server's name):

```text
ubuntu@ip-…:~$
```

| If you see | It means | Do this |
|---|---|---|
| `Permission denied (publickey)` | wrong key file, or wrong user name | use the key the admin gave you and the user `ubuntu` |
| `UNPROTECTED PRIVATE KEY FILE` | the key file is readable by others | repeat step 1 |
| `Connection timed out` | wrong address, or your network blocks port 22 | check the address; try another network; ask the admin |

---

## B. AWS Session Manager (no key file)

You need, once, on your computer:
1. **AWS CLI version 2**: https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html
2. **Session Manager plugin**: https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-install-plugin.html
3. Your AWS login set up as a profile. Run this and answer with what the admin gives you (start URL, region,
   account, role):

```bash
aws configure sso
```

Every time you connect:

```bash
aws sso login --profile <PROFILE>
```

A browser page opens: approve it. Then:

```bash
aws ssm start-session --target <INSTANCE_ID> --profile <PROFILE> --region ap-south-1
```

You arrive as the user `ssm-user` in a very plain shell (`$`). Type this first to get a normal shell:

```bash
bash
```

From here everything works the same as after SSH, except that you cannot copy files with `scp`.

---

## Switching between users ("hats")

The server has three users you will use. Each guide step says which one you must be.

| Hat | What it is for | How to switch to it | The prompt ends with |
|---|---|---|---|
| `ubuntu` | the user you log in as | (you start here) | `ubuntu@ip-…:~$` |
| `root` | admin jobs: backups, editing files in `/etc`, publishing the portal | `sudo -i` | `root@ip-…:~#` |
| `deploy` | the app's own user: `git`, `npm`, `pm2` | `sudo -iu deploy` | `deploy@ip-…:~$` |

- To go back to the previous hat, type `exit`.
- Not sure who you are? Type `whoami`.
- `sudo` never asks for a password here.
- From `root` you can still switch to deploy with `sudo -iu deploy`.

> Typing `exit` at the `ubuntu` prompt logs you out of the server. That is fine, you can log in again.

## Copy and paste in a terminal

| Where | Paste with |
|---|---|
| Mac Terminal | Cmd+V |
| Windows Terminal / PowerShell | Ctrl+V or right-click |
| Linux terminal | Ctrl+Shift+V |

Paste **one box at a time**, press Enter, and read the output before the next box. If a box has several lines
they run one after another; if one of them fails, the lines after it may still run, so read everything.

## Logging out

Type `exit` until the connection closes (once per hat, then once more for the server), or just close the
window.
