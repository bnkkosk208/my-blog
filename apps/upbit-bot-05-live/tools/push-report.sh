#!/usr/bin/env bash
# 하루 요약(server/data/report/latest.json)을 비공개 GitHub 저장소 하나에 올린다. 기본은 꺼짐
# 설정 파일 server/data/report-push.conf 가 없거나 REPORT_PUSH=on 이 아니면 아무것도 하지 않는다
#   REPORT_PUSH=on
#   REPORT_REPO=git@github.com:내계정/비공개저장소.git
#   REPORT_KEY=/절대/경로/배포키        (그 저장소에만 쓸 수 있는 배포 키)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DATA="${REPORT_DATA_DIR:-$ROOT/server/data}"
CONF="$DATA/report-push.conf"
[ -f "$CONF" ] || exit 0

# 설정은 실행하지 않고 글자로만 읽는다
conf() { sed -n "s/^[[:space:]]*$1=//p" "$CONF" | tail -n 1 | tr -d '\r' | sed 's/[[:space:]]*$//'; }
[ "$(conf REPORT_PUSH)" = "on" ] || exit 0

REPO="$(conf REPORT_REPO)"
KEY="$(conf REPORT_KEY)"
SRC="$DATA/report/latest.json"

die() { echo "push-report: $1" >&2; exit 1; }

[[ "$REPO" =~ ^git@github\.com:([A-Za-z0-9_-]+)/([A-Za-z0-9_.-]+)$ ]] || die "REPORT_REPO는 git@github.com:계정/저장소.git 모양이어야 합니다"
OWNER="${BASH_REMATCH[1]}"
NAME="${BASH_REMATCH[2]%.git}"
[ "$(printf '%s' "$NAME" | tr '[:upper:]' '[:lower:]')" != "my-blog" ] || die "my-blog는 공개 저장소라 쓸 수 없습니다"
[ -f "$KEY" ] || die "REPORT_KEY 파일이 없습니다"
[ -f "$SRC" ] || die "아직 요약 파일이 없습니다"

# 요약에 키·토큰·IP·메일처럼 보이는 글자가 있으면 올리지 않는다
if grep -Eiq '(access|secret)[_-]?key|token|bearer|eyJ[A-Za-z0-9_-]{10}|[0-9]{1,3}(\.[0-9]{1,3}){3}|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}|\.ts\.net' "$SRC"; then
  die "요약에 올리면 안 되는 글자가 있어 멈췄습니다"
fi

# 로그인 없이 보이면 공개 저장소다. 404일 때만 올린다(확인하지 못해도 올리지 않는다)
CODE="$(curl -s -o /dev/null -m 15 -w '%{http_code}' "https://api.github.com/repos/$OWNER/$NAME" || true)"
[ "$CODE" = "404" ] || die "비공개 저장소인지 확인하지 못했습니다(응답 ${CODE:-없음})"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
export GIT_SSH_COMMAND="ssh -i '$KEY' -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=accept-new"
git clone -q --depth 1 "$REPO" "$WORK/repo"
cd "$WORK/repo"
mkdir -p reports
DAY="$(sed -n 's/^  "at": "\([0-9-]\{10\}\).*/\1/p' "$SRC" | head -n 1)"
[ -n "$DAY" ] || die "요약의 날짜를 읽지 못했습니다"
cp "$SRC" latest.json
cp "$SRC" "reports/report-$DAY.json"
git add latest.json "reports/report-$DAY.json"
git diff --cached --quiet && exit 0
git -c user.name="upbit-bot-05-live" -c user.email="bot@localhost" commit -q -m "report $DAY"
git push -q origin HEAD
