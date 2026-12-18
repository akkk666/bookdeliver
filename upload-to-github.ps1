param(
    [string]$CommitMessage = ''
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Set-Location -LiteralPath $PSScriptRoot

Write-Host "========================================" -ForegroundColor Cyan
Write-Host " 书递 - 一键上传到 GitHub" -ForegroundColor Cyan
Write-Host "========================================" -ForegroundColor Cyan
Write-Host ""

if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
    Write-Host "未找到 Git，请确认 Git 已安装。" -ForegroundColor Red
    exit 1
}

git rev-parse --is-inside-work-tree *> $null
if ($LASTEXITCODE -ne 0) {
    Write-Host "当前目录不是 Git 仓库，请确认脚本放在项目根目录。" -ForegroundColor Red
    exit 1
}

$currentBranch = (git branch --show-current).Trim()
if ($currentBranch -ne 'main') {
    Write-Host "当前分支是 $currentBranch，不是 main。请先切回 main 分支再上传。" -ForegroundColor Red
    exit 1
}

$origin = git remote get-url origin
if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($origin)) {
    Write-Host "未找到 origin 远程仓库，请先联系助手配置。" -ForegroundColor Red
    exit 1
}
Write-Host "远程仓库：$origin"
Write-Host ""

$status = git status --porcelain
if ($status) {
    Write-Host "检测到以下改动：" -ForegroundColor Yellow
    git -c core.quotepath=false status --short
    Write-Host ""
    if ([string]::IsNullOrWhiteSpace($CommitMessage)) {
        $CommitMessage = Read-Host "请输入本次更新说明（直接回车使用默认说明）"
    }
    if ([string]::IsNullOrWhiteSpace($CommitMessage)) {
        $CommitMessage = "更新代码 " + (Get-Date -Format "yyyy-MM-dd HH:mm")
    }

    git add -A
    if ($LASTEXITCODE -ne 0) {
        Write-Host "暂存改动失败，请把上面的报错发给助手。" -ForegroundColor Red
        exit 1
    }

    git diff --cached --quiet
    if ($LASTEXITCODE -eq 0) {
        Write-Host "没有可提交的改动。" -ForegroundColor Yellow
    } else {
        $msgFile = Join-Path $env:TEMP ("bookdeliver-commit-" + [guid]::NewGuid().ToString("N") + ".txt")
        [System.IO.File]::WriteAllText($msgFile, $CommitMessage, (New-Object System.Text.UTF8Encoding($false)))
        git commit -F $msgFile
        $commitExit = $LASTEXITCODE
        Remove-Item $msgFile -ErrorAction SilentlyContinue
        if ($commitExit -ne 0) {
            Write-Host "提交失败，请把上面的报错发给助手。" -ForegroundColor Red
            exit 1
        }
        Write-Host "已提交：$CommitMessage" -ForegroundColor Green
    }
} else {
    Write-Host "没有发现未提交的改动。" -ForegroundColor Yellow
}

Write-Host ""
Write-Host "正在上传到 GitHub..." -ForegroundColor Cyan
git push origin main
if ($LASTEXITCODE -ne 0) {
    Write-Host ""
    Write-Host "上传失败。可能原因：网络异常、SSH 登录失效，或远程仓库有新的提交。" -ForegroundColor Red
    Write-Host "请把上面的报错内容发给助手。" -ForegroundColor Red
    exit 1
}

Write-Host ""
Write-Host "上传成功！最新代码已经同步到 GitHub。" -ForegroundColor Green
git log -1 --oneline
Write-Host ""
Write-Host "仓库地址：https://github.com/akkk666/bookdeliver" -ForegroundColor Cyan
