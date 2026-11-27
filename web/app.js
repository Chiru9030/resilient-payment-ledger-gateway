(function () {
  function authHeaders() {
    var key = $('#apiKeyInput').val().trim();
    return key ? { 'X-API-Key': key } : {};
  }

  function formatErr(xhr) {
    return 'HTTP ' + xhr.status + ': ' + (xhr.responseText || 'Request failed');
  }

  function refreshReady() {
    $.ajax({ url: '/readyz', method: 'GET' })
      .done(function (res) {
        $('#kpiReady').text(res.status === 'ready' ? 'READY' : 'DEGRADED');
      })
      .fail(function (xhr) {
        $('#kpiReady').text('DOWN (' + xhr.status + ')');
      });
  }

  function refreshBalances() {
    var cId = $('#custId').val().trim();
    var mId = $('#merchId').val().trim();
    if (cId) {
      $.ajax({ url: '/v1/accounts/' + encodeURIComponent(cId), headers: authHeaders() })
        .done(function (a) { $('#kpiCustBal').text(a.balance); })
        .fail(function (xhr) { $('#walletOut').text(formatErr(xhr)); });
      $.ajax({ url: '/v1/accounts/' + encodeURIComponent(cId) + '/entries?limit=25', headers: authHeaders() })
        .done(function (res) {
          var tbody = $('#entriesBody').empty();
          (res.entries || []).forEach(function (e) {
            var tr = $('<tr></tr>');
            tr.append($('<td></td>').text(e.id));
            tr.append($('<td></td>').text(e.direction));
            tr.append($('<td></td>').text(String(e.amount)));
            tr.append($('<td></td>').text(e.currency));
            tr.append($('<td></td>').text(String(e.balanceAfter)));
            tr.append($('<td></td>').text(e.createdAt));
            tbody.append(tr);
          });
        })
        .fail(function (xhr) { $('#walletOut').text(formatErr(xhr)); });
    }
    if (mId) {
      $.ajax({ url: '/v1/accounts/' + encodeURIComponent(mId), headers: authHeaders() })
        .done(function (a) { $('#kpiMerchBal').text(a.balance); })
        .fail(function (xhr) { $('#walletOut').text(formatErr(xhr)); });
    }
  }

  $('#refreshBtn').on('click', function () { refreshReady(); refreshBalances(); });
  $('#loadEntriesBtn').on('click', refreshBalances);
  $('#apiKeyInput').on('change', refreshBalances);

  $('#setupWalletsBtn').on('click', function () {
    var h = authHeaders();
    $.when(
      $.ajax({ url: '/v1/accounts', method: 'POST', contentType: 'application/json', headers: h, data: JSON.stringify({ ownerId: 'user_' + Date.now(), type: 'USER_WALLET', currency: 'USD', initialBalance: 0 }) }),
      $.ajax({ url: '/v1/accounts', method: 'POST', contentType: 'application/json', headers: h, data: JSON.stringify({ ownerId: 'merch_' + Date.now(), type: 'MERCHANT_WALLET', currency: 'USD', initialBalance: 0 }) })
    ).then(function (cRes, mRes) {
      var cust = cRes[0];
      var merch = mRes[0];
      $('#custId').val(cust.id);
      $('#merchId').val(merch.id);
      return $.ajax({
        url: '/v1/accounts/' + encodeURIComponent(cust.id) + '/deposit',
        method: 'POST',
        contentType: 'application/json',
        headers: h,
        data: JSON.stringify({ amount: 10000, currency: 'USD', description: 'Console wallet seed deposit' })
      }).then(function () {
        $('#walletOut').text('Customer: ' + cust.id + ' ($100.00 deposited) | Merchant: ' + merch.id);
        refreshBalances();
      });
    }).fail(function (xhr) {
      $('#walletOut').text(formatErr(xhr));
    });
  });

  $('#transferBtn').on('click', function () {
    $.ajax({
      url: '/v1/transfers',
      method: 'POST',
      contentType: 'application/json',
      headers: authHeaders(),
      data: JSON.stringify({
        fromAccountId: $('#custId').val().trim(),
        toAccountId: $('#merchId').val().trim(),
        amount: Number($('#txAmount').val() || 100),
        currency: 'USD',
        description: 'Console transfer'
      })
    }).done(function (res) {
      $('#txOut').text(JSON.stringify(res, null, 2));
      refreshBalances();
    }).fail(function (xhr) {
      $('#txOut').text(formatErr(xhr));
    });
  });

  $('#holdBtn').on('click', function () {
    $.ajax({
      url: '/v1/authorizations',
      method: 'POST',
      contentType: 'application/json',
      headers: authHeaders(),
      data: JSON.stringify({
        customerAccountId: $('#custId').val().trim(),
        merchantAccountId: $('#merchId').val().trim(),
        amount: Number($('#txAmount').val() || 100),
        currency: 'USD',
        timeoutSeconds: 300
      })
    }).done(function (res) {
      $('#txOut').text(JSON.stringify(res, null, 2));
      refreshBalances();
    }).fail(function (xhr) {
      $('#txOut').text(formatErr(xhr));
    });
  });

  $(document).ready(refreshReady);
})();
