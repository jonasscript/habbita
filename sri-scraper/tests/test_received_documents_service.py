from sri_scraper.config import Settings
from sri_scraper.received_documents import ReceivedDocumentsService


def test_extracts_captcha_message_before_empty_results():
    service = ReceivedDocumentsService(Settings())
    response = """<?xml version='1.0' encoding='UTF-8'?>
    <partial-response>
      <changes>
        <update id="frmPrincipal:messages">
          <![CDATA[
            <div class="ui-messages-error">Captcha incorrecta esta pagina esta protegida por reCAPTCHA</div>
          ]]>
        </update>
        <update id="frmPrincipal:panelListaComprobantes">
          <![CDATA[
            <tbody id="frmPrincipal:tablaCompRecibidos_data">
              <tr class="ui-widget-content ui-datatable-empty-message"><td>No existen datos</td></tr>
            </tbody>
          ]]>
        </update>
      </changes>
    </partial-response>"""

    message = service._extract_captcha_or_error_message(response)

    assert message is not None
    assert "Captcha incorrecta" in message
