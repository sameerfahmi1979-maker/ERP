#Requires -Version 7.5
[CmdletBinding()]param([string]$AuthDirectory=$PSScriptRoot)
$ErrorActionPreference='Stop'
# Poll is replayable against the native operation ledger. Never wrap begin, PUT,
# read-back or ack in a retry loop. Unknown commit outcomes need reconciliation.
function Invoke-IndexPoll {
  for ($attempt=1; $attempt -le 3; $attempt++) {
    try {
      return Invoke-IndexNative @{p_action='poll'}
    } catch {
      $failure=$_.Exception.GetBaseException()
      $httpFailure=$_.Exception
      while($httpFailure -isnot [Net.Http.HttpRequestException] -and $httpFailure.InnerException){
        $httpFailure=$httpFailure.InnerException
      }
      $status=if($failure.Data['index_poll_timeout'] -eq $true){500}else{0}
      $transient=$failure -is [TimeoutException] -or $failure -is [OperationCanceledException]
      if($httpFailure -is [Net.Http.HttpRequestException]){
        $status=[int]$httpFailure.StatusCode
        $transient=$status -in @(408,429,502,503,504) -or
          ($status -eq 0 -and $httpFailure.HttpRequestError -in @('ConnectionError','NameResolutionError','ResponseEnded'))
      }
      if(-not $transient -or $attempt -eq 3){throw}
      $delay=1000*$attempt + (Get-Random -Minimum 0 -Maximum 1000)
      [Console]::Error.WriteLine(([ordered]@{
        state='poll_retry';attempt=$attempt;http=$status;delayMs=$delay
      } | ConvertTo-Json -Compress))
      Start-Sleep -Milliseconds $delay
    }
  }
}

function Assert-IndexResponse($Action,$Reply) {
  # Keep arrays from being unwrapped into a valid-looking scalar receipt.
  if($Action -ceq 'ack'){
    if($Reply -isnot [string]){throw 'Invalid index acknowledgment.'}
    return
  }
  if($Reply -isnot [Collections.IDictionary] -or $Reply.state -isnot [string]){
    throw 'Invalid index operation.'
  }
  if($Reply.state -ceq 'unchanged'){
    if($Reply.bytes -isnot [long] -or $Reply.bytes -lt 0 -or $Reply.bytes -gt 4194304 -or
      $Reply.sha256 -isnot [string] -or $Reply.sha256 -cnotmatch '\A[0-9a-f]{64}\z' -or
      $Reply.etag -isnot [string] -or $Reply.etag -cnotmatch '\A"[!#-~]{1,1024}"\z'){
      throw 'Invalid confirmed index binding.'
    }
    return
  }
  # A failed begin can return just the reconcile state. A poll returning
  # reconcile includes the complete operation for physical read-back.
  if($Reply.state -cne 'prepared' -and ($Reply.state -cne 'reconcile' -or $Action -ceq 'begin')){return}
  if($Reply.payload -isnot [string] -or $Reply.payload.Length -gt 4194304 -or
    $Reply.bytes -isnot [long] -or $Reply.policyRevision -isnot [long] -or
    $Reply.operation -isnot [string] -or $Reply.baseEtag -isnot [string]){
    throw 'Invalid index operation binding.'
  }
  foreach($name in 'sha256','baseSha256','scopeProof','eligibleSha256'){
    if($Reply[$name] -isnot [string] -or $Reply[$name] -cnotmatch '\A[0-9a-f]{64}\z'){
      throw 'Invalid index operation hash.'
    }
  }
  if($Action -ceq 'begin'){return}
  # The enrolled cycle checks the closed schema, hashes, scope and renewal
  # graph. Check the *wire* image too: a repeated key can hide a different
  # value from a parser, and PowerShell comparisons coerce arrays and booleans.
  $p=ConvertFrom-Json -InputObject $Reply.payload -AsHashtable -DateKind String -NoEnumerate -Depth 6
  if($p -isnot [Collections.IDictionary] -or $p.schema_version -isnot [long] -or
    $p.company_id -isnot [long] -or $p.branch_id -isnot [long] -or $p.revision -isnot [long] -or
    $p.connection_id -isnot [string] -or $p.generated_at -isnot [string] -or $p.generated_at -cmatch '[^\x20-\x7e]' -or
    -not [string]::Equals($Reply.payload,(ConvertTo-Json -InputObject $p -Compress -Depth 6),[StringComparison]::Ordinal)){
    throw 'Invalid index projection encoding.'
  }
  foreach($key in 'files','renewals'){
    if(!$p.Contains($key)){continue}
    if($p[$key] -isnot [array]){throw 'Invalid index collection.'}
    foreach($row in $p[$key]){
      if($row -isnot [Collections.IDictionary]){throw 'Invalid index row.'}
      foreach($value in $row.Values){
        if($value -isnot [string] -or $value -cmatch '[^\x20-\x7e]'){throw 'Invalid index field.'}
      }
    }
  }
}

function Invoke-IndexPublication($Poll,$Ack,$Read,$Put,$Begin) {
  $plan=& $Poll
  if($plan.state -ceq 'access_review_due'){
    # An expired access attestation must not trigger even a Graph read.
    return [pscustomobject]@{state=$plan.state;writes=0}
  }
  Invoke-StandingIndexCycle { $plan }.GetNewClosure() $Ack $Read $Put $Begin
}

function Write-IndexResult($Result) {
  # Only these states have verified remote bytes. Never serialize a raw receipt.
  $verified=$Result.state -cin @('published','recovered','unchanged')
  $known=$verified -or $Result.state -cin @('disabled','access_review_due','source_conflict','prior_source_changed',
    'qualified_transport_size_exceeded','reconcile','replanned','authority_changed',
    'precondition_failed','unconfirmed','ack_pending')
  if($Result.state -cnotmatch '\A[a-z_]+\z' -or -not $known -or $Result.state -isnot [string] -or $Result.writes -notin @(0,1)){
    throw 'Unexpected index cycle result.'
  }
  $size=$null
  if($verified){
    if($null -eq $Result.bytes -or [long]$Result.bytes -lt 0 -or [long]$Result.bytes -gt 4194304){
      throw 'Invalid verified byte count.'
    }
    $size=[long]$Result.bytes
  }
  [ordered]@{state=$Result.state;writes=[int]$Result.writes;verified=$verified;bytes=$size} | ConvertTo-Json -Compress
}
$service='__SERVICE__'
if($env:ALGT_INDEX_STANDING_PUBLICATION -cne '1'){Write-IndexResult ([pscustomobject]@{state='disabled';writes=0});return}
if($env:RAILWAY_PROJECT_ID -ne '__PROJECT__' -or $env:RAILWAY_ENVIRONMENT_ID -ne '__ENVIRONMENT__' -or
  $env:RAILWAY_SERVICE_ID -ne $service -or $env:ALGT_INDEX_WRITER_RAILWAY_SERVICE_ID -ne $service -or $env:RAILWAY_SERVICE_NAME -cne 'algt-dms-index-writer'){throw 'Unregistered index service.'}
if((Get-FileHash -LiteralPath (Join-Path $PSScriptRoot 'StandingIndexCycle.psm1')).Hash -ne '044123e45172f67910ec434a2028799c4a69cb33fef29989b623bf11ec9e790d' -or
  (Get-FileHash -LiteralPath (Join-Path $AuthDirectory 'AlgtIndexWriterAuth.psm1')).Hash -ne '3e0c03698a5702a799a49da2339c6df6785be12ef9c86056ee22f659287ac150' -or
  (Get-FileHash -LiteralPath (Join-Path $AuthDirectory 'AlgtIndexWriterHosted.psm1')).Hash -ne '6142f009dcd7161b5bb880b54de92e01e76b0c4148ab5bc5d9c29fea19d6c538'){throw 'Index identity adapter differs from the enrolled release.'}
$publicKey=$env:ALGT_INDEX_SUPABASE_PUBLISHABLE_KEY
$publicCredential=$publicKey -cmatch '^sb_publishable_[A-Za-z0-9_-]{10,256}$'
if(-not $publicCredential -and $publicKey -cmatch '^eyJ[A-Za-z0-9_-]+\.([A-Za-z0-9_-]{10,2048})\.[A-Za-z0-9_-]{20,600}$'){
  try{
    $segment=$Matches[1].Replace('-','+').Replace('_','/');$segment+='='*((4-$segment.Length%4)%4)
    $claims=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($segment))|ConvertFrom-Json -AsHashtable
    $publicCredential=$claims.role -ceq 'anon' -and $claims.ref -ceq '__REF__' -and $claims.iss -ceq 'supabase' -and -not $claims.Contains('sub')
  }catch{$publicCredential=$false}
}
if($env:ALGT_INDEX_NATIVE_RPC_KEY -cnotmatch '^[A-Za-z0-9_-]{43}$' -or -not $publicCredential){
  throw 'The isolated index RPC credential or publishable project key is unavailable.'
}
Import-Module (Join-Path $AuthDirectory 'AlgtIndexWriterAuth.psm1')
Import-Module (Join-Path $AuthDirectory 'AlgtIndexWriterHosted.psm1')
Import-Module (Join-Path $PSScriptRoot 'StandingIndexCycle.psm1') -DisableNameChecking
$handler=[Net.Http.HttpClientHandler]::new()
$handler.AllowAutoRedirect=$false;$handler.UseCookies=$false;$handler.UseProxy=$false;$handler.UseDefaultCredentials=$false
$http=[Net.Http.HttpClient]::new($handler)
$http.Timeout=[timespan]::FromSeconds(28)
$endpoint=[Uri]'https://__REF__.supabase.co/rest/v1/rpc/dms_restricted_index_cycle'
function Invoke-IndexNative([hashtable]$Request) {
  $script:step=$Request.p_action; $m=[Net.Http.HttpRequestMessage]::new([Net.Http.HttpMethod]::Post,$endpoint)
  $response=$null;$stream=$null;$sink=$null
  try{
    $m.Headers.Add('apikey',$env:ALGT_INDEX_SUPABASE_PUBLISHABLE_KEY)
    $m.Headers.Add('x-algt-index-key',$env:ALGT_INDEX_NATIVE_RPC_KEY)
    $m.Headers.Add('x-algt-index-service',$service)
    $m.Headers.Add('Accept','application/json')
    $m.Content=[Net.Http.StringContent]::new(($Request|ConvertTo-Json -Compress),[Text.Encoding]::UTF8,'application/json')
    $response=$http.Send($m,[Net.Http.HttpCompletionOption]::ResponseHeadersRead)
    if([int]$response.StatusCode -ne 200 -or $response.Content.Headers.ContentType.MediaType -cne 'application/json'){
      # PostgREST reports a PostgreSQL statement timeout as HTTP 500. Only
      # recognize the specific cancellation code in a small bounded JSON body.
      if($Request.p_action -ceq 'poll' -and [int]$response.StatusCode -eq 500 -and
        $response.Content.Headers.ContentType.MediaType -ceq 'application/json'){
        $deadline=[Threading.CancellationTokenSource]::new([timespan]::FromSeconds(3))
        $sqlTimeout=$false
        try{
          $null=$response.Content.LoadIntoBufferAsync(8192,$deadline.Token).GetAwaiter().GetResult()
          $problem=$response.Content.ReadAsStringAsync($deadline.Token).GetAwaiter().GetResult() |
            ConvertFrom-Json -AsHashtable -Depth 8 -DateKind String
          $sqlTimeout=$problem -is [Collections.IDictionary] -and $problem.code -ceq '57014'
        }catch{$sqlTimeout=$false}finally{$deadline.Dispose()}
        if($sqlTimeout){
          $timeout=[TimeoutException]::new('Index poll query canceled.')
          $timeout.Data['index_poll_timeout']=$true
          throw $timeout
        }
      }
      throw [Net.Http.HttpRequestException]::new('Unexpected native RPC response.',$null,$response.StatusCode)
    }
    if($response.Content.Headers.ContentLength -gt 11000000){throw 'Native operation exceeds the qualified transport bound.'}
    $stream=$response.Content.ReadAsStream();$sink=[IO.MemoryStream]::new();$buffer=[byte[]]::new(16384)
    $deadline=[Threading.CancellationTokenSource]::new([timespan]::FromSeconds(24))
    try{
      while(($n=$stream.ReadAsync($buffer,0,$buffer.Length,$deadline.Token).GetAwaiter().GetResult()) -gt 0){
        if($sink.Length+$n -gt 11000000){throw 'Native operation exceeds the qualified transport bound.'};$sink.Write($buffer,0,$n)
      }
      $json=[Text.UTF8Encoding]::new($false,$true).GetString($sink.GetBuffer(),0,[int]$sink.Length)
      $reply=ConvertFrom-Json -InputObject $json -AsHashtable -DateKind String -Depth 8 -NoEnumerate
      Assert-IndexResponse $Request.p_action $reply
      return $reply
    }finally{$deadline.Dispose();[Array]::Clear($buffer);[Array]::Clear($sink.GetBuffer())}
  }finally{if($stream){$stream.Dispose()};if($sink){$sink.Dispose()};if($response){$response.Dispose()};$m.Dispose()}
}
$poll={Invoke-IndexPoll}
$ack={param($op,$digest,$etag) Invoke-IndexNative @{p_action='ack';p_operation=$op;p_sha=$digest;p_etag=$etag}}
$begin={param($op,$digest,$etag) Invoke-IndexNative @{p_action='begin';p_operation=$op;p_sha=$digest;p_etag=$etag}}
$script:step='auth';$session=$null;$client=$null
try{
  $session=Invoke-AlgtHostedIndexWriterAuthentication -DedicatedServiceId $service -Resource Graph -ReturnSession
  $client=New-AlgtIndexWriterGraphClient -Session $session -EnableConditionalSave
  $read={$script:step='witness';Read-StandingGraphWitness $client};$put={param($bytes,$etag) $script:step='put';$client.WriteConditional($bytes,$etag)}
  $result=Invoke-IndexPublication $poll $ack $read $put $begin
  if($result.state -ceq 'replanned'){$result=Invoke-IndexPublication $poll $ack $read $put $begin}
  Write-IndexResult $result
  if($result.state -cnotin @('published','recovered','unchanged','disabled')){exit 2}
}catch{
  [Console]::Error.WriteLine(([ordered]@{state='cycle_failed';step=$script:step;error=$_.Exception.GetBaseException().GetType().Name;verified=$false}|ConvertTo-Json -Compress))
  exit 1
}
finally{if($client -is [IDisposable]){$client.Dispose()};if($session -is [IDisposable]){$session.Dispose()};$http.Dispose()}
