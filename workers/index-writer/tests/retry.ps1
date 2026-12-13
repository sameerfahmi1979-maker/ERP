#Requires -Version 7.5
# Run with pwsh -NoProfile -File workers/index-writer/tests/retry.ps1
# Import only the named functions. The writer entry point and its credentials are never loaded.
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$path = Join-Path $PSScriptRoot '../Invoke-StandingIndexCycle.ps1'
$tokens = $null
$errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($path, [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw "Writer parse failed: $($errors[0].Message)" }
foreach ($name in 'Invoke-IndexPoll','Write-IndexResult','Assert-IndexResponse','Invoke-IndexPublication') {
    $defs = @($ast.FindAll({
        param($node)
        $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name
    }, $true))
    if ($defs.Count -ne 1) { throw "Expected exactly one $name" }
    . ([scriptblock]::Create($defs[0].Extent.Text))
}

function Invoke-IndexNative($payload) {
    if ($payload.Count -ne 1 -or $payload.p_action -ne 'poll') { throw 'Only poll may retry' }
    $script:attempts++
    $fault = $script:sequence.Dequeue()
    if ($null -ne $fault) { throw $fault }
    return [pscustomobject]@{ state = 'synthetic-poll-ok' }
}
function Start-Sleep([int]$Milliseconds) {
    if ($Milliseconds -lt 1 -or $Milliseconds -gt 30000) { throw "Invalid backoff $Milliseconds" }
    $script:sleeps++
}
function New-HttpFailure([int]$Status) {
    [System.Net.Http.HttpRequestException]::new('synthetic failure', $null, [Net.HttpStatusCode]$Status)
}
function Assert-Poll([string]$Label, [Exception[]]$Faults, [int]$Expected, [switch]$Fails) {
    $script:sequence = [Collections.Generic.Queue[object]]::new()
    foreach ($fault in $Faults) { $script:sequence.Enqueue($fault) }
    $script:sequence.Enqueue($null)
    $script:attempts = $script:sleeps = 0
    $failed = $false
    $answer = $null
    try { $answer = @(Invoke-IndexPoll) } catch { $failed = $true }
    if ($failed -ne $Fails.IsPresent -or $script:attempts -ne $Expected -or $script:sleeps -ne ($Expected - 1)) {
        throw "$Label failed: attempts=$script:attempts sleeps=$script:sleeps failed=$failed"
    }
    if (!$failed -and ($answer.Count -ne 1 -or $answer[0].state -ne 'synthetic-poll-ok')) {
        throw "$Label leaked diagnostics or changed the poll result"
    }
    $script:passed++
}
$script:passed = 0
Assert-Poll 'immediate' @() 1
foreach ($status in 408,429,502,503,504) {
    Assert-Poll "transient $status" @((New-HttpFailure $status)) 2
}
foreach ($status in 400,401,403,404,409,412,500) {
    Assert-Poll "terminal $status" @((New-HttpFailure $status)) 1 -Fails
}
foreach ($kind in 'ConnectionError','NameResolutionError','ResponseEnded') {
    Assert-Poll $kind @([Net.Http.HttpRequestException]::new([Net.Http.HttpRequestError]$kind,'offline',$null,$null)) 2
}
Assert-Poll 'TLS failure' @([Net.Http.HttpRequestException]::new([Net.Http.HttpRequestError]::SecureConnectionError,'tls',$null,$null)) 1 -Fails
Assert-Poll 'timeouts' @([OperationCanceledException]::new('client'), [TimeoutException]::new('SQL timeout')) 3
Assert-Poll 'budget' @((New-HttpFailure 503), (New-HttpFailure 503), (New-HttpFailure 503)) 3 -Fails
Assert-Poll 'permission revoked during retry' @((New-HttpFailure 429), (New-HttpFailure 403)) 2 -Fails
Assert-Poll 'other failure' @([InvalidOperationException]::new('bad data')) 1 -Fails

foreach ($state in 'published','recovered','unchanged','access_review_due','ack_pending','reconcile','precondition_failed','disabled') {
    $expectsBytes = $state -in 'published','recovered','unchanged'
    $json = Write-IndexResult ([pscustomobject]@{state=$state; writes=0; bytes=31; raw='synthetic confidential content'})
    $record = $json | ConvertFrom-Json -AsHashtable
    if ($record.Count -ne 4 -or $record.state -cne $state -or $record.writes -ne 0 -or
        $record.verified -ne $expectsBytes -or !$record.Contains('bytes') -or
        ($expectsBytes -and $record.bytes -ne 31) -or (!$expectsBytes -and $null -ne $record.bytes)) {
        throw "Unsafe result for $state"
    }
    $script:passed++
}
foreach ($bad in @(
    @{state='not-a-state';writes=0}
    @{state='published';writes=2;bytes=31}
    @{state='published';writes=1;bytes=-1}
    @{state='published';writes=1;bytes=4194305}
)) {
    $rejected = $false
    try { $null = Write-IndexResult ([pscustomobject]$bad) } catch { $rejected = $true }
    if (!$rejected) { throw 'Untrusted result was accepted' }
    $script:passed++
}
# No private module or Graph client should be reached on expired access.
$expired = Invoke-IndexPublication { @{state='access_review_due'} } $null { throw 'unexpected read' } $null $null
if ($expired.state -cne 'access_review_due' -or $expired.writes -ne 0) { throw 'Expired access used' }
$script:passed++
& {
    function Invoke-StandingIndexCycle($poll,$ack,$read,$put,$begin) { & $poll }
    $script:polls = 0
    $disabled = Invoke-IndexPublication { $script:polls++; @{state='disabled'} } $null $null $null $null
    if ($disabled.state -cne 'disabled' -or $script:polls -ne 1) { throw 'Plan lost or polled twice' }
    $script:passed++
}

# The projection is sent byte-for-byte after validation. Protect it against
# duplicate fields, implicit scalar conversions and non-printable suffixes.
$digest = 'a' * 64
$sample = '{"schema_version":1,"company_id":1,"branch_id":1,"revision":2,"connection_id":"example","generated_at":"example","files":[{"outcome":"filed"}]}'
$op = @{state='prepared'; payload=$sample; bytes=[long]$sample.Length; policyRevision=1L;
    operation='example'; baseEtag='"a"'; sha256=$digest; baseSha256=$digest; scopeProof=$digest; eligibleSha256=$digest}
Assert-IndexResponse poll $op
$script:passed++
foreach ($payload in @(
    $sample.Replace('"outcome":','"outcome":"concealed","outcome":')
    $sample.Replace('"branch_id":1','"branch_id":true')
    $sample.Replace('"revision":2','"revision":[2]')
    $sample.Replace('"filed"','["filed"]')
    $sample.Replace('"filed"','"filed\n"')
    $sample.Replace('"filed"','null')
    $sample.Replace('{"outcome":"filed"}','false')
    $sample.Replace('[{"outcome":"filed"}]','"wrong"')
)) {
    $op.payload = $payload
    $rejected = $false
    try { Assert-IndexResponse poll $op } catch { $rejected = $true }
    if (!$rejected) { throw 'Ambiguous payload accepted' }
    $script:passed++
}
# Exercise the native response decoder with a fake client and synthetic headers only.
& {
    $native = @($ast.FindAll({
        param($node)
        $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Invoke-IndexNative'
    }, $true))
    if ($native.Count -ne 1) { throw 'Missing native RPC decoder' }
    $source = $native[0].Extent.Text -replace '\$env:\w+', "'synthetic'"
    . ([scriptblock]::Create($source))
    $service = 'synthetic'
    $endpoint = 'https://example.invalid/'
    $http = [pscustomobject]@{ body = ''; calls = 0; status = 500 }
    Add-Member -InputObject $http -MemberType ScriptMethod -Name Send -Value {
        param($message,$completion)
        $this.calls++
        $res = [Net.Http.HttpResponseMessage]::new([Net.HttpStatusCode]$this.status)
        $res.Content = [Net.Http.StringContent]::new($this.body, [Text.Encoding]::UTF8, 'application/json')
        return $res
    }
    foreach ($case in @(
        ,@('poll','{"code":"57014"}', [TimeoutException])
        ,@('poll','{"code":"42501"}', [Net.Http.HttpRequestException])
        ,@('poll','malformed', [Net.Http.HttpRequestException])
        ,@('ack','{"code":"57014"}', [Net.Http.HttpRequestException])
        ,@('begin','{"code":"57014"}', [Net.Http.HttpRequestException])
    )) {
        $http.body = $case[1]
        $http.calls = 0
        $kind = $null
        try { $null = Invoke-IndexNative @{p_action=$case[0]} } catch { $kind = $_.Exception.GetType() }
        if ($kind -ne $case[2] -or $http.calls -ne 1) {
            throw "Unexpected response handling for $($case[0]): $kind"
        }
        $script:passed++
    }
    $http.status = 200
    foreach ($case in @(
        ,@('ack','["confirmed"]')
        ,@('poll','[{"state":"prepared"}]')
        ,@('poll','{"state":["disabled"]}')
        ,@('poll','{"state":"unchanged","bytes":true,"sha256":"invalid","etag":"bad"}')
        ,@('poll','{"state":"prepared","payload":"{}"}')
        ,@('begin','{"state":"prepared","operation":["one"]}')
    )) {
        $http.body = $case[1]
        $rejected = $false
        try { $null = Invoke-IndexNative @{p_action=$case[0]} } catch { $rejected = $true }
        if (!$rejected) { throw 'Ambiguous native receipt accepted' }
        $script:passed++
    }
    $http.body = '"confirmed"'
    if ((Invoke-IndexNative @{p_action='ack'}) -cne 'confirmed') { throw 'Single ack lost' }
    $script:passed++
}
Write-Output "PASS $script:passed synthetic index retry and result checks"
